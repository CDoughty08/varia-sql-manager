// The job document's Steps › Flow view (docs/sql-server-agent.md › Steps › Flow; mocks rx-flow*) against the fake backend's Nightly job
// (tests/fixtures/backend.mjs, VARIA_TEST_BACKEND=workbench): the document opens on List and the switch shows Flow, drawn by the Pixi canvas
// with the steps' accessible tree over it. Nightly's last step goes to the next step, so the End warning shows with its fix; the keyboard
// moves the selection, Shift+F10 opens the step's menu whose On Failure › makes a loop (warned), Enter docks the List's editor, a ✗ port
// dragged onto a step sets Go to step, List shows the same draft, and Save sends it. Screenshots in Dark and Light go to artifacts/.
import { electron, expect } from './fixtures/smoke.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chooseExplorerMenuItem } from './fixtures/explorer-tree.mjs'
import { connectDialogWindow, documentFrame, documentTab, documentVerb, editorSurface, editorTextbox, gridPart, inspectorTab, liveGrid, seeToast, statusBar, submitConnect, toolbarButton } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'agent-flow-profile-'))
const control = await mkdtemp(resolve('artifacts', 'agent-flow-backend-'))
await writeFile(resolve(control, 'agent-node'), '')
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('Steps Flow suite exceeded its time limit.'); app.process()?.kill(); process.exitCode = 1 }, 120000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
let step = 'start'
page.on('pageerror', error => failures.push(error.message))

const job = documentFrame(page, 'Nightly')
const tree = job.getByRole('tree', { name: 'Steps flow, in step order', exact: true })
const item = n => tree.getByRole('treeitem').nth(n - 1)
const checks = job.getByRole('list', { name: /^Flow checks/ })
const saves = async () => parseCalls(await readFile(resolve(control, 'calls.jsonl'), 'utf8').catch(() => '')).filter(call => call.method === 'actions.execute' && call.params.action === 'agentJob').map(call => call.params)

try {
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(window, dialog, { timeout: 30000 })
  await chooseExplorerMenuItem(page, ['server-a', 'SQL Server Agent'], 'Job Activity Monitor')
  await liveGrid(page, 'Jobs').locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: /^Nightly$/ }) }).locator(gridPart.cell).nth(2).dblclick()
  await expect(documentTab(page, 'Job Properties - Nightly')).toHaveAttribute('aria-selected', 'true')

  step = 'switch'
  // Every document opens on List; the switch leads the list's header, then the graph's toolbar.
  await inspectorTab(job, 'Steps').click()
  const views = job.getByRole('radiogroup', { name: 'Steps View', exact: true })
  await expect(views.getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true')
  // A radio group's keys: one tab stop, and the arrow chooses Flow.
  await views.getByRole('radio', { name: 'List' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(views.getByRole('radio', { name: 'Flow' })).toBeFocused()
  await expect(views.getByRole('radio', { name: 'Flow' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(views.getByRole('radio', { name: 'List' })).toBeFocused()
  await views.getByRole('radio', { name: 'Flow' }).click()
  await expect(tree.getByRole('treeitem')).toHaveCount(3)
  // The tree's own canvas: History's duration chart is a canvas too.
  await expect(tree.locator('canvas')).toBeVisible()
  await expect(item(1)).toHaveAccessibleName('Step 1, Check integrity, T-SQL, Start step. On success, go to the next step. On failure, quit reporting failure.')
  await expect(item(3)).toHaveAccessibleName(/On success, go to the next step, which fails the job\./)
  await tree.scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'artifacts/agent-flow-dark.png' })

  step = 'end'
  // The last step goes to the next step: warned, with Quit Reporting Success as its fix.
  const end = checks.getByRole('listitem').filter({ hasText: 'Step 3 goes to the next step, but it is the last step' })
  await expect(end).toBeVisible()
  await end.getByRole('button', { name: 'Quit Reporting Success' }).click()
  await expect(end).toHaveCount(0)
  await expect(item(3)).toHaveAccessibleName(/On success, quit reporting success\./)
  await expect(documentVerb(job, 'Nightly', /^Save/)).toBeEnabled()

  step = 'keyboard'
  // The tree keeps focus over the canvas: Down selects step 2 and its summary follows; Shift+F10 opens its menu below the node.
  await tree.focus()
  await page.keyboard.press('ArrowDown')
  await expect(item(2)).toHaveAttribute('aria-selected', 'true')
  await expect(job.getByRole('region', { name: 'Selected step' })).toContainText('Rebuild indexes')
  await page.keyboard.press('Shift+F10')
  const menu = page.getByRole('menu', { name: 'Step actions', exact: true })
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: /On Failure/ }).click()
  const failure = page.getByRole('menu', { name: 'On Failure' })
  await expect(failure.getByRole('menuitemradio', { name: /Quit the Job Reporting Failure/ })).toHaveAttribute('aria-checked', 'true')
  await failure.getByRole('menuitemradio', { name: /Go to Step 1: Check integrity/ }).click()
  await expect(item(2)).toHaveAccessibleName(/On failure, go to step 1, loop\./)
  await expect(checks.getByRole('listitem').filter({ hasText: 'Steps 1 and 2 can repeat' })).toBeVisible()

  step = 'editor'
  // Enter docks the List's step editor beside the graph; Close Editor goes back to the summary.
  // First verify summary-mode and edit-mode side panel resizing via the standalone SplitSash (PR 10).
  const dragSash = async (sash, dx) => {
    const box = await sash.boundingBox()
    expect(box).toBeTruthy()
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    await page.mouse.move(cx + dx, cy, { steps: 6 })
    await page.mouse.up()
  }
  const [origW, origH] = await page.evaluate(() => [window.innerWidth, window.innerHeight])
  const flowToolbar = job.getByRole('toolbar', { name: 'Steps flow', exact: true })
  const hideVitals = job.getByRole('button', { name: 'Hide Vitals Panel', exact: true })
  const showVitals = job.getByRole('button', { name: 'Show Vitals Panel', exact: true })
  // Temporarily hide Vitals (instead of closing Dockview panes) so the flow pane fits > 1040 px in edit mode
  // without disturbing Dockview's root grid or reducing the Job document height on 1024x768 displays.
  // On narrow windows (<= 900 px job page width, e.g. 1024x768 CI), UI-204 starts Vitals hidden in overlay mode.
  const vitalsStartedDocked = await hideVitals.count() > 0
  if (vitalsStartedDocked) await hideVitals.first().click()
  await expect(showVitals).toBeVisible()
  const initialFlowBox = await flowToolbar.boundingBox()
  const chromeDelta = Math.max(0, origW - Math.round(initialFlowBox.width))
  const wideW = Math.min(1560, Math.max(origW, 1120 + chromeDelta))
  if (wideW > origW) await resizeContent(app, page, wideW, origH)
  if (!vitalsStartedDocked) {
    await expect(hideVitals.first()).toBeVisible()
    await hideVitals.first().click()
  }
  await expect(showVitals).toBeVisible()
  await expect.poll(async () => (await flowToolbar.boundingBox())?.width ?? 0).toBeGreaterThan(1040)

  const summarySash = job.getByRole('separator', { name: 'Resize step details panel', exact: true })
  await expect(summarySash).toBeVisible()
  const selectedRegion = job.getByRole('region', { name: 'Selected step' })
  const summaryBefore = await selectedRegion.boundingBox()
  await dragSash(summarySash, -56)
  await expect.poll(async () => (await selectedRegion.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(summaryBefore.width + 36)
  const savedSummaryWidth = await page.evaluate(() => localStorage.getItem('varia.split.agent.jobFlow.side'))
  expect(Number(savedSummaryWidth)).toBeGreaterThanOrEqual(416)

  await tree.focus()
  await page.keyboard.press('Enter')
  const editor = job.getByRole('group', { name: 'Step 2: Rebuild indexes', exact: true })
  await expect(editor.getByLabel('On Failure', { exact: true })).toHaveValue(/^goto:/)
  await expect(job.getByText('Step 2 of 3')).toBeVisible()
  // Edit mode has its own independently persisted SplitSash width when flow width > 1040 px.
  const editSash = job.getByRole('separator', { name: 'Resize step editor panel', exact: true })
  await expect(editSash).toBeVisible()
  const editorBefore = await editor.boundingBox()
  await dragSash(editSash, -48)
  await expect.poll(async () => (await editor.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(editorBefore.width + 28)
  const savedEditWidth = await page.evaluate(() => localStorage.getItem('varia.split.agent.jobFlow.editSide'))
  expect(Number(savedEditWidth)).toBeGreaterThanOrEqual(588)
  expect(await page.evaluate(() => localStorage.getItem('varia.split.agent.jobFlow.side'))).toBe(savedSummaryWidth)

  // Verify narrow-pane @container agent-flow stacking: 761..1040 px stacks edit mode only while keeping summary mode's sash; <= 760 px stacks both.
  const settledW = await page.evaluate(() => window.innerWidth)
  const settledFlowW = Math.round((await flowToolbar.boundingBox()).width)
  const exactDelta = Math.max(0, settledW - settledFlowW)
  await resizeContent(app, page, Math.max(920, 900 + exactDelta), origH)
  await expect.poll(async () => (await flowToolbar.boundingBox())?.width ?? 0).toBeGreaterThan(760)
  await expect.poll(async () => (await flowToolbar.boundingBox())?.width ?? 9999).toBeLessThanOrEqual(1040)
  await expect(editSash).toBeHidden()
  await expect.poll(async () => (await tree.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(260)

  await job.getByRole('button', { name: 'Close Editor' }).click()
  await expect(editor).toHaveCount(0)
  // The button went with the editor: the focus is back on the step in the graph.
  await expect(tree).toBeFocused()
  await expect(summarySash).toBeVisible()
  // Stacked, the editor opens below what shows: it comes into view, the wheel goes back to the graph, and closing it does too.
  await expect(flowToolbar).toBeInViewport({ ratio: 1 })
  await tree.focus()
  await page.keyboard.press('Enter')
  await expect(editor.getByLabel('Step Name', { exact: true })).toBeInViewport({ ratio: 1 })
  // The graph is out of view, so its keys (Delete) are not in reach either.
  await expect(editor.getByLabel('Step Name', { exact: true })).toBeFocused()
  // Also over the command's text, which has nothing of its own to scroll.
  await editorSurface(editor).hover()
  await page.mouse.wheel(0, -4000)
  await expect(flowToolbar).toBeInViewport({ ratio: 1 })
  await job.getByRole('button', { name: 'Close Editor' }).click()
  await expect(flowToolbar).toBeInViewport({ ratio: 1 })

  await resizeContent(app, page, Math.max(700, 680 + exactDelta), origH)
  await expect.poll(async () => (await flowToolbar.boundingBox())?.width ?? 9999).toBeLessThanOrEqual(760)
  await expect(summarySash).toBeHidden()
  await expect.poll(async () => (await tree.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(260)

  // Return above 1120 px flow width so Flow stays unstacked (> 760 px) even with Vitals (272 px) docked,
  // verify unstacking, reset summary width, and verify docked Vitals toggles graph width before restoring origW.
  const unstackedW = Math.min(1560, Math.max(origW, 1120 + exactDelta))
  await resizeContent(app, page, unstackedW, origH)
  await expect(summarySash).toBeVisible()
  await summarySash.dblclick()
  await expect.poll(async () => page.evaluate(() => localStorage.getItem('varia.split.agent.jobFlow.side'))).toBe('380')
  await showVitals.click()
  await expect(hideVitals.first()).toBeVisible()
  // The percentage reads the graph's own zoom, and takes it back to 100%.
  const percentage = job.getByRole('button', { name: 'Reset Zoom to 100%', exact: true })
  await percentage.click()
  await expect(percentage).toHaveText('100%')
  await job.getByRole('button', { name: 'Zoom In', exact: true }).click()
  await expect(percentage).not.toHaveText('100%')
  await percentage.click()
  await expect(percentage).toHaveText('100%')
  await job.getByRole('button', { name: 'Fit to View', exact: true }).click()
  await tree.scrollIntoViewIfNeeded()
  // Vitals gives the graph its width and takes it back: the fitted graph stays whole in its pane.
  const whole = async () => {
    const pane = await tree.boundingBox(), boxes = await Promise.all([1, 2, 3].map(at => item(at).boundingBox()))
    return boxes.every(box => box.x >= pane.x && box.y >= pane.y && box.x + box.width <= pane.x + pane.width && box.y + box.height <= pane.y + pane.height)
  }
  const narrow = (await tree.boundingBox()).width
  await hideVitals.first().click()
  await expect.poll(async () => (await tree.boundingBox()).width).toBeGreaterThan(narrow)
  await showVitals.click()
  await expect.poll(async () => (await tree.boundingBox()).width).toBe(narrow)
  await expect.poll(whole).toBe(true)
  if (unstackedW !== origW) await resizeContent(app, page, origW, origH)

  step = 'drag'
  // A ✗ port dragged onto a step sets Go to step: step 3's failure port (70 % across, at the node's foot) onto step 1. The tree items sit
  // over their nodes, so their boxes say where the canvas drew them, once closing the editor has placed the graph again (a frame later).
  let last
  await expect.poll(async () => { const box = JSON.stringify(await item(3).boundingBox()), same = box === last; last = box; return same }).toBe(true)
  const from = await item(3).boundingBox(), to = await item(1).boundingBox()
  await page.mouse.move(from.x + from.width * 0.7, from.y + from.height)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 })
  await page.mouse.up()
  await expect(item(3)).toHaveAccessibleName(/On failure, go to step 1, loop\./)

  step = 'offscreen'
  // Switched to History, the graph unmounts and releases its canvas (and GPU context); back on Steps a new one draws it where it was.
  const before = await item(1).boundingBox()
  await inspectorTab(job, 'History').click()
  await expect(tree).toHaveCount(0)
  await expect(tree.locator('canvas')).toHaveCount(0)
  await inspectorTab(job, 'Steps').click()
  await expect(tree.locator('canvas')).toBeVisible()
  const after = await item(1).boundingBox()
  expect([Math.round(after.x - before.x), after.width]).toEqual([0, before.width])

  step = 'list'
  // List shows the same draft: step 3's failure goes to step 1.
  await views.getByRole('radio', { name: 'List' }).click()
  const list = job.getByRole('listbox', { name: 'Steps', exact: true })
  await expect(list.getByRole('option').nth(2)).toContainText('Step 1')
  await views.getByRole('radio', { name: 'Flow' }).click()
  await expect(tree.getByRole('treeitem')).toHaveCount(3)

  step = 'light'
  await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
  await page.screenshot({ path: 'artifacts/agent-flow-light.png' })

  step = 'save'
  await documentVerb(job, 'Nightly', /^Save/).click()
  await seeToast(page, 'The job was saved.')
  await expect(documentVerb(job, 'Nightly', 'Save')).toBeDisabled()
  await expect.poll(async () => (await saves()).length).toBe(1)
  const writes = (await saves())[0].agentJob.steps.writes
  const written = id => { const write = writes.find(item => item.id === id); return write && [write.onSuccessAction, write.onFailAction, write.onFailStepId] }
  expect([written(2), written(3)]).toEqual([[3, 4, 1], [1, 4, 1]])

  step = 'save from the command'
  // Ctrl+S in the docked editor's command: the save reads the job into a new text, and the caret stays in it for the next key.
  await tree.focus()
  await page.keyboard.press('Enter')
  await editorSurface(job).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('-- one ')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await saves()).length).toBe(2)
  await expect(documentVerb(job, 'Nightly', 'Save')).toBeDisabled()
  await expect(editorTextbox(job)).toBeFocused()
  await page.keyboard.type('two ')
  await expect(editorSurface(job)).toContainText(/--\s+one\s+two/)
  // Nothing unsaved is left for the close to ask about.
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await saves()).length).toBe(3)
  await expect(documentVerb(job, 'Nightly', 'Save')).toBeDisabled()
  console.log('Steps Flow passed: List and Flow show one draft; checks, the step menu, the docked editor and a port drag edit it, and Save sends it.')
} catch (error) {
  failures.push(`${step}: ${error.message}`)
  await page.screenshot({ path: 'artifacts/agent-flow-failure.png' }).catch(() => {})
} finally {
  clearTimeout(watchdog)
  await app.close().catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
if (failures.length) {
  console.error(failures.join('\n'))
  process.exitCode = 1
}
