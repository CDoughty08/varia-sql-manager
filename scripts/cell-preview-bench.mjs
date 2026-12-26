// Manual, report-only. After npm run build:smoke, run node scripts/cell-preview-bench.mjs [--screenshot].
// Each run measures one unpinned drawer in a fresh workbench with the synthetic Results smoke backend.
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { electron, expect } from './fixtures/smoke.mjs'
import { enlargeOutput, pinStackedResults } from './fixtures/results-pane.mjs'
import {
  backendReady, cellPreview, connectDialogWindow, editorTextbox, gridCell, part,
  outputPane, outputStatus, outputView, resultGrid, submitConnect, toolbarButton
} from './fixtures/ui.mjs'

const mac = process.platform === 'darwin'
const timeout = 30_000
const screenshot = process.argv.includes('--screenshot') ? join('artifacts', 'cell-preview-' + Date.now() + '.png') : undefined

// Pretty becomes available before the last model chunk. Wait for the closing root tag in Monaco itself
// and distinguish the two XML cells by their line numbers, even if the old selection is still painted.
async function filledXml(page, large) {
  const drawer = cellPreview(page)
  await expect(drawer.getByRole('radio', { name: 'Pretty', exact: true })).toHaveAttribute('aria-checked', 'true', { timeout })
  await expect(drawer.getByRole('radio', { name: 'Pretty', exact: true })).toBeEnabled({ timeout })
  const editor = page.locator(part.previewEditor)
  const textbox = editor.getByRole('textbox')
  await expect(editor).toBeVisible({ timeout })
  let lastLine
  await expect.poll(async () => {
    await textbox.focus()
    await page.keyboard.press(mac ? 'Meta+ArrowDown' : 'Control+End')
    lastLine = Math.max(...(await drawer.locator('.margin-view-overlays .line-numbers').allTextContents()).map(Number))
    if (!(lastLine > 0) || (lastLine > 100_000) !== large) return false
    return editor.locator('.view-line').evaluateAll(lines => lines.some(line => line.textContent.trim() === '</root>'))
  }, { timeout, message: 'Cell Preview should render the final formatted XML line' }).toBe(true)
  return lastLine
}

// Select just the newline before the closing root. Run Monaco's own copy handler with an isolated
// DataTransfer so neither the user's clipboard nor a copy of the full value participates in the measurement.
async function selectionEol(page) {
  await page.keyboard.press(mac ? 'Meta+ArrowLeft' : 'Home')
  await page.keyboard.press('Shift+ArrowLeft')
  const eol = await page.locator(part.previewEditor).getByRole('textbox').evaluate(input => {
    const data = new DataTransfer()
    input.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }))
    const text = data.getData('text/plain')
    return text === '\r\n' ? 'CRLF' : text === '\n' ? 'LF' : undefined
  })
  if (!eol) throw new Error('Monaco did not copy the selected line break.')
  return eol
}

async function heapBytes(page, cdp) {
  // Let the UI commit and paint after the readiness checks. Include the entire renderer's V8 heap.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await cdp.send('HeapProfiler.collectGarbage')
  return (await cdp.send('Runtime.getHeapUsage')).usedSize
}

async function measure(application) {
  const page = await application.firstWindow()
  page.setDefaultTimeout(timeout)
  let errors = 0
  page.on('pageerror', () => { errors++ })
  await application.evaluate(({ BrowserWindow, dialog }) => {
    BrowserWindow.getAllWindows()[0].showInactive()
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout })
  await pinStackedResults(page)
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(application)
  await dialog.getByLabel('Server Name', { exact: true }).fill('reporting-demo')
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(window, dialog)
  await editorTextbox(page).focus()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText('-- varia-fake: sets=L1*3')
  await page.keyboard.press('F5')
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout })
  const xml = row => gridCell(resultGrid(page, 'Result 1'), row, 1)
  await expect(xml(2)).toBeVisible({ timeout })
  await enlargeOutput(page)

  const cdp = await page.context().newCDPSession(page)
  // Count CSS-hidden editors too. Merely hiding the drawer does not release the preview model.
  const preview = page.locator(part.previewEditor)
  const editors = page.locator(part.nonMessageEditors)
  await expect(preview).toHaveCount(0)
  const before = await editors.count()
  expect(before).toBeGreaterThan(0)
  const outputHeight = (await outputPane(page).boundingBox()).height
  const hide = async () => {
    await expect(preview).toHaveCount(1)
    await expect(editors).toHaveCount(before + 1)
    const messages = outputView(page, /^Messages/)
    await messages.click()
    await expect(messages).toHaveAttribute('aria-selected', 'true')
    await expect(preview).toHaveCount(0, { timeout })
    await expect(editors).toHaveCount(before, { timeout })
    return heapBytes(page, cdp)
  }

  // Warm the editor and Messages before sampling. Both hidden measurements leave the same query and
  // grid open behind Messages. Returning to Results exercises a small-to-large change in one drawer.
  await xml(0).click()
  await filledXml(page, false)
  const baselineBytes = await hide()
  await outputView(page, /^Results/).click()
  await filledXml(page, false)
  await xml(2).click()
  const lines = await filledXml(page, true)
  const copiedEol = await selectionEol(page)
  const visibleBytes = await heapBytes(page, cdp)
  if (screenshot) await page.screenshot({ path: screenshot })
  const hiddenBytes = await hide()
  if (errors) throw new Error('Renderer errors during Cell Preview measurement: ' + errors)
  console.log(JSON.stringify({ lines, copiedEol, outputHeight, baselineBytes, visibleBytes, hiddenBytes, retainedBytes: hiddenBytes - baselineBytes, screenshot }))
}

await mkdir('artifacts', { recursive: true })
const root = await realpath(resolve('artifacts'))
if (dirname(root) !== await realpath(process.cwd()) || basename(root) !== 'artifacts') throw new Error('Unexpected artifacts directory.')
const profile = await mkdtemp(join(root, 'cell-preview-profile-'))
let application
try {
  const control = join(profile, 'control')
  await mkdir(join(control, 'hold'), { recursive: true })
  const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_BACKEND_DIR: control, VARIA_TEST_NODE: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  await measure(application)
} finally {
  try { await application?.close() }
  finally {
    const current = await realpath(profile)
    if (current === profile && dirname(current) === root && /^cell-preview-profile-[a-zA-Z0-9]{6}$/.test(basename(current)))
      await rm(current, { recursive: true, force: true, maxRetries: 5 })
  }
}
