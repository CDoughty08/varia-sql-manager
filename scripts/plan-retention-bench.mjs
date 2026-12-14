// Run from the assigned worktree with the unpackaged app and Release .NET sidecar already built.
// node scripts/plan-retention-bench.mjs after-1 [--screenshot] [--recover] [--matched]. No database connection.
// Use before-1 on a build preceding admission. Add --peak for an independent no-GC load sample.
import { electron, expect } from './fixtures/smoke.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { activeDocumentName, backendReady, closeDocumentButton, documentTab, documentTabs, editorGroups, newQueryInGroupButton, planViewer, toolbarButton } from './fixtures/ui.mjs'
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const label = process.argv[2] ?? 'after'
if (!/^(before|after)(-[0-9]+)?$/.test(label)) throw Error('Use before or after with an optional trial number.')
const peak = process.argv.includes('--peak')
const recovery = process.argv.includes('--recover')
const screenshots = process.argv.includes('--screenshot')
await mkdir('artifacts', { recursive: true })
const root = await realpath(resolve('artifacts'))
if (dirname(root) !== await realpath(process.cwd()) || basename(root) !== 'artifacts') throw Error('Unexpected artifact directory.')
const profile = await mkdtemp(join(root, 'plan-retention-profile-'))
// Four comparable graphs below the limit on both builds, distinct from the admission stress case.
const matched = process.argv.includes('--matched')
if (matched && recovery) throw Error('Recovery requires the pressure case.')
const counts = matched ? [3850, 3950, 4050, 4150] : [7850, 7950, 8050, 8150]
const names = counts.map(count => 'Report-' + count + '.sqlplan')
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^VARIA_TEST_|^VARIA_SMOKE_PROFILE$|^ELECTRON_RUN_AS_NODE$/.test(key)) delete env[key]
Object.assign(env, { VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_HOT_EXIT: '0' })
let app, read, phase = 'setup', errors = 0
const samples = []
let sampling = false, high = 0, ticks = 0, replacementPeak
try {
  for (const [i, count] of counts.entries()) {
    const start = 10000 * i
    const children = Array.from({ length: count - 1 }, (_, j) =>
      '<RelOp NodeId="' + (start + j + 1) + '" PhysicalOp="Constant Scan" LogicalOp="Constant Scan" EstimateRows="1"><ConstantScan /></RelOp>').join('')
    const xml = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.6"><BatchSequence><Batch><Statements>' +
      '<StmtSimple StatementId="' + (i + 1) + '" StatementType="SELECT" StatementText="Report ' + (i + 1) + '"><QueryPlan>' +
      '<RelOp NodeId="' + start + '" PhysicalOp="Concatenation" LogicalOp="Concatenation"><Concat>' + children +
      '</Concat></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>'
    await writeFile(join(profile, names[i]), xml, { flag: 'wx' })
  }
  phase = 'startup'
  app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  const page = await app.firstWindow()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', () => errors++)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  await expect(backendReady(page)).toBeVisible({ timeout: 30_000 })
  await resizeContent(app, page, 1780, 1000)
  const cdp = await page.context().newCDPSession(page)
  const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  const gate = await page.evaluateHandle(() => {
    const sheet = new CSSStyleSheet()
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    return sheet
  })
  const hide = name => gate.evaluate((sheet, name) => sheet.replaceSync(name ? '[aria-label="' + name + '"] { display: none !important }' : ''), name)
  read = () => page.evaluate(() => {
    const viewers = Array.from(document.querySelectorAll('[aria-label="Execution plan viewer"]'))
    const visible = el => !!(el.getClientRects().length && el.clientWidth && el.clientHeight)
    const sizes = viewers.map(view => parseInt(view.querySelector('[aria-label="Plan outline"] [role="status"]')?.textContent, 10) || 0)
    return {
      viewers: viewers.length, visible: viewers.filter(visible).length,
      sizes,
      parsed: viewers.filter(view => view.querySelector('select[aria-label="Plan statement"]:enabled')).length,
      operators: sizes.reduce((a, b) => a + b, 0),
      canvases: viewers.filter(view => view.querySelector('[aria-label="Query plan canvas"] canvas')).length,
      drawn: viewers.filter(view => Array.from(view.querySelectorAll('[aria-label="Query plan canvas"] canvas')).some(visible)).length,
      loadActions: viewers.filter(view => Array.from(view.querySelectorAll('button:enabled')).some(b => /^Load(?:\s|$)/i.test(b.getAttribute('aria-label') || b.textContent.trim()))).length
    }
  })
  const sample = async stage => {
    await frames()
    if (!sampling) await cdp.send('HeapProfiler.collectGarbage')
    await frames()
    if (!sampling) await cdp.send('HeapProfiler.collectGarbage')
    const heap = await cdp.send('Runtime.getHeapUsage')
    const planTabs = (await Promise.all(names.map(name => documentTab(page, name).count()))).reduce((a, b) => a + b, 0)
    const row = { stage, planTabs, ...await read(), jsHeapBytes: heap.usedSize, embedderHeapBytes: heap.embedderHeapUsedSize, backingBytes: heap.backingStorageSize }
    samples.push(row)
    console.log(JSON.stringify(row))
    return row
  }
  const tabs = documentTabs(page).getByRole('tab')
  await expect(tabs).toHaveCount(1)
  await sample('startup')
  phase = 'blankEditors'
  // Preserve the same four blank tabs at both ends. Switching to XML would introduce four large rendered Monaco editors.
  const blanks = [await activeDocumentName(page)]
  const split = async (anchor, item) => {
    await newQueryInGroupButton(editorGroups(page).filter({ has: documentTab(page, anchor) })).click()
    await expect(tabs).toHaveCount(blanks.length + 1)
    const name = await activeDocumentName(page)
    await documentTab(page, name).focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: item, exact: true }).click()
    blanks.push(name)
    await expect(editorGroups(page)).toHaveCount(blanks.length)
  }
  await split(blanks[0], 'Split Right')
  await split(blanks[0], 'Split Down')
  await split(blanks[1], 'Split Down')
  await sample('blankEditors')
  sampling = peak
  const monitor = async () => {
    while (sampling) {
      const { usedSize } = await cdp.send('Runtime.getHeapUsage')
      ticks++
      high = Math.max(high, usedSize)
      await new Promise(resolve => setTimeout(resolve, 16))
    }
  }
  const monitored = monitor().catch(() => errors++)
  phase = 'open'
  await hide('Query plan canvas')
  const activate = async name => {
    await documentTab(page, name).click()
    await expect.poll(() => activeDocumentName(page)).toBe(name)
  }
  for (const [i, name] of names.entries()) {
    await activate(blanks[i])
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, join(profile, name))
    await expect(toolbarButton(page, 'Open')).toBeEnabled()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+O' : 'Control+O')
    await expect(documentTab(page, name)).toBeVisible()
    await expect(toolbarButton(page, 'Open')).toBeEnabled()
  }
  phase = 'parsed'
  await expect(planViewer(editorGroups(page))).toHaveCount(4)
  const properties = planViewer(editorGroups(page)).getByRole('button', { name: 'Properties', exact: true }).first()
  if (await properties.getAttribute('aria-pressed') === 'true') await properties.click()
  await page.mouse.move(3, 3)
  const before = label.startsWith('before')
  await expect.poll(async () => {
    const s = await read()
    return before || matched ? s.parsed === 4 && s.operators === counts.reduce((sum, n) => sum + n) && !s.loadActions : s.parsed === 2 && s.loadActions === 2 && s.operators >= 15_800 && s.operators <= 16_200
  }, { timeout: 60_000 }).toBe(true)
  expect((await sample('parsed')).canvases).toBe(0)
  phase = 'graphed'
  await hide('')
  await expect.poll(async () => {
    const s = await read()
    return before || matched ? s.drawn === 4 : s.drawn === 2 && s.loadActions === 2
  }, { timeout: 60_000 }).toBe(true)
  const ready = await sample('graphed')
  expect(ready.planTabs).toBe(4)
  expect(ready.sizes.filter(Boolean).every(n => counts.includes(n))).toBe(true)
  sampling = false
  await monitored
  if (peak) console.log(JSON.stringify({ sampledPeak: high, samples: ticks }))
  if (screenshots) await page.screenshot({ path: join(root, label + '-plans.png') })
  if (!before && recovery) {
    phase = 'replace'
    const initial = { high, ticks }
    sampling = peak
    high = ticks = 0
    const replacing = monitor().catch(() => errors++)
    // Walk every split twice. Verify the specific viewer that requested space becomes active.
    const views = planViewer(editorGroups(page))
    const visited = new Set()
    const verify = async () => {
      const s = await read()
      return s.drawn === 2 && s.loadActions === 2 && s.operators >= 15_800 && s.operators <= 16_200 &&
        s.sizes.filter(Boolean).every(n => counts.includes(n))
    }
    let swaps = 0
    for (let turn = 0; turn < 2; turn++) {
      for (const i of [3, 2, 1, 0]) {
        const view = views.nth(i)
        const load = view.getByRole('button', { name: 'Load plan', exact: true })
        if (await load.count()) {
          await load.click()
          await expect(view.locator('canvas').first()).toBeVisible()
          await expect.poll(verify, { timeout: 30_000 }).toBe(true)
          if (!swaps && screenshots) await page.screenshot({ path: join(root, label + '-loaded.png') })
          swaps++
        }
        await expect(view.getByRole('combobox', { name: 'Plan statement', exact: true })).toBeEnabled()
        visited.add((await read()).sizes[i])
      }
    }
    expect(swaps).toBeGreaterThanOrEqual(4)
    expect([...visited].sort((a, b) => a - b)).toEqual(counts)
    await sample('recovered')
    sampling = false
    await replacing
    if (peak) {
      replacementPeak = { bytes: high, ticks }
      console.log(JSON.stringify({ swaps, replacementPeak }))
    }
    high = initial.high
    ticks = initial.ticks
    // A short editor split must still offer the entire action without a clipped hit target.
    await gate.evaluate(sheet => sheet.replaceSync('[aria-label="Execution plan viewer"] { max-height: 86px !important }'))
    await frames()
    const bounds = await views.evaluateAll(elements => elements.flatMap(view => {
      const load = Array.from(view.querySelectorAll('button')).find(button => button.textContent === 'Load plan')
      if (!load) return []
      const outer = view.getBoundingClientRect(), inner = load.getBoundingClientRect()
      return [inner.height > 0 && inner.top >= outer.top && inner.bottom <= outer.bottom && inner.left >= outer.left && inner.right <= outer.right]
    }))
    expect(bounds).toEqual([true, true])
    await hide('')
  }
  phase = 'canvasHidden'
  await hide('Query plan canvas')
  await expect.poll(async () => (await read()).canvases).toBe(0)
  await sample('canvasHidden')
  phase = 'viewerHidden'
  await hide('Execution plan viewer')
  await expect.poll(async () => (await read()).visible).toBe(0)
  expect((await sample('viewerHidden')).viewers).toBe(4)
  phase = 'unmounted'
  for (const name of blanks) await activate(name)
  await expect.poll(async () => (await read()).viewers).toBe(0)
  expect((await sample('unmounted')).planTabs).toBe(4)
  phase = 'closed'
  for (const name of names) {
    await documentTab(page, name).hover()
    await closeDocumentButton(page, name).click()
    await expect(documentTab(page, name)).toHaveCount(0)
    await expect(toolbarButton(page, 'Open')).toBeEnabled()
    await unlink(join(profile, name))
  }
  await hide('')
  await page.mouse.move(3, 3)
  await expect(tabs).toHaveCount(4)
  await expect(editorGroups(page)).toHaveCount(4)
  expect((await sample('closed')).planTabs).toBe(0)
  expect(errors).toBe(0)
  await gate.dispose()
  await cdp.detach()
} catch (error) {
  console.error(error)
  process.exitCode = 1
  console.error('Measurement incomplete at ' + phase, read ? await read().catch(() => null) : null)
} finally {
  sampling = false
  await app?.close()
  await writeFile(join(root, 'plan-retention-live-' + label + (matched ? '-matched' : '') + (peak ? '-peak' : '') + (recovery ? '-recovery' : '') + '.json'), JSON.stringify({ operators: counts, ticks, sampledPeak: high, replacementPeak, errors, complete: !process.exitCode, samples }, null, 2) + '\n')
  // Only the isolated profile created for this launch can be removed.
  const target = await realpath(profile)
  if (target === profile && dirname(target) === root && /^plan-retention-profile-[a-zA-Z0-9]{6}$/.test(basename(target))) {
    await rm(target, { recursive: true, force: true, maxRetries: 4 })
  }
}
