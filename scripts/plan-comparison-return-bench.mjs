// Run against the built app and Release backend. No database or saved profile is needed.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { electron, expect } from './fixtures/smoke.mjs'
import { activeDocumentName, backendReady, documentTab, planCanvas, quickInputActive, selectOpenDocument, toolbarButton } from './fixtures/ui.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'

const trial = process.argv[2] ?? 'after'
if (!/^(before|after)(-[0-9]+)?$/.test(trial)) throw Error('Use before or after with an optional trial number.')
await mkdir('artifacts', { recursive: true })
const root = await realpath(resolve('artifacts'))
if (dirname(root) !== await realpath(process.cwd()) || basename(root) !== 'artifacts') throw Error('Unexpected artifact directory.')
const profile = await mkdtemp(join(root, 'comparison-profile-'))
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^VARIA_TEST_|^VARIA_SMOKE_PROFILE$|^ELECTRON_RUN_AS_NODE$/.test(key)) delete env[key]
Object.assign(env, { VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_HOT_EXIT: '0' })
const names = ['Left-8000.sqlplan', 'Right-8000.sqlplan']
const samples = []
let app, meter
try {
  const children = Array.from({ length: 7999 }, (_, i) => '<RelOp NodeId="' + (i + 1) + '" PhysicalOp="Constant Scan" LogicalOp="Constant Scan" EstimateRows="1"><ConstantScan /></RelOp>').join('')
  for (const name of names) {
    await writeFile(join(profile, name), '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.6"><BatchSequence><Batch><Statements>' +
      '<StmtSimple StatementId="1" StatementType="SELECT" StatementText="Report"><QueryPlan><RelOp NodeId="0" PhysicalOp="Concatenation" LogicalOp="Concatenation" EstimateRows="' +
      (name === names[0] ? 1 : 2) + '"><Concat>' + children + '</Concat></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>', { flag: 'wx' })
  }
  app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
  const page = await app.firstWindow()
  let errors = 0
  page.on('pageerror', () => errors++)
  page.setDefaultTimeout(30_000)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  await expect(backendReady(page)).toBeVisible({ timeout: 30_000 })
  await resizeContent(app, page, 1700, 960)
  const query = await activeDocumentName(page)
  for (const name of names) {
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, join(profile, name))
    await expect(toolbarButton(page, 'Open')).toBeEnabled()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+O' : 'Control+O')
    await expect(documentTab(page, name)).toHaveAttribute('aria-selected', 'true')
    await expect(planCanvas(page).locator('canvas')).toHaveCount(1, { timeout: 30_000 })
  }
  await page.keyboard.press('F1')
  await page.keyboard.type('plan history')
  await expect(quickInputActive(page)).toContainText('View: Plan History')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Compare plans', exact: true }).click()
  const comparison = page.getByRole('region', { name: 'Plan comparison', exact: true })
  for (const [i, side] of ['Left', 'Right'].entries()) {
    await comparison.getByRole('combobox', { name: side + ' comparison input', exact: true }).selectOption({ label: 'Document · ' + names[i] })
  }

  // Only the benchmark process wraps the real handler. Count successful backend replies and, for the pending
  // case, hold delivery until the tab is back so the test does not depend on how fast the local parser runs.
  meter = await app.evaluateHandle(({ ipcMain }) => {
    const channel = 'varia:request', request = ipcMain._invokeHandlers?.get(channel)
    if (!request) throw Error('Cannot instrument the Electron request handler in this build.')
    let calls = 0, replies = 0, gate, resume
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, method, ...args) => {
      if (method !== 'plans.parse') return request(event, method, ...args)
      ++calls
      const result = await request(event, method, ...args)
      if (result.ok) ++replies
      if (gate) await gate
      return result
    })
    return {
      read: () => ({ calls, replies }),
      hold() { gate = new Promise(resolve => { resume = resolve }) },
      release() { resume?.(); gate = undefined }
    }
  })
  const read = () => meter.evaluate(meter => meter.read())
  const compare = () => comparison.getByRole('button', { name: 'Compare selected plans', exact: true }).click()
  const ready = async () => {
    await comparison.getByRole('status').filter({ hasText: '1 paired operator · 15998 ambiguous operators' }).waitFor()
    for (const side of ['Left', 'Right']) await planCanvas(comparison.getByRole('region', { name: side + ' plan view' })).locator('canvas').waitFor()
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  }
  const measure = async (phase, start, before) => {
    await ready()
    const elapsedMs = Math.round(performance.now() - start)
    const { calls, replies } = await read()
    expect(replies).toBe(calls)
    const sample = { phase, elapsedMs, backendParses: replies - before }
    samples.push(sample)
    console.log(JSON.stringify(sample))
  }
  let start = performance.now()
  await compare()
  await measure('initial', start, 0)
  const hide = async () => {
    await selectOpenDocument(page, query)
    await expect(comparison).toHaveCount(0)
  }
  await hide()
  const previous = (await read()).replies
  start = performance.now()
  await selectOpenDocument(page, 'Plan History')
  await measure('return', start, previous)

  const done = (await read()).replies
  await meter.evaluate(meter => meter.hold())
  await compare()
  await expect.poll(async () => (await read()).calls - done).toBe(2)
  await hide()
  start = performance.now()
  await selectOpenDocument(page, 'Plan History')
  await expect(comparison.getByRole('status').filter({ hasText: 'Preparing comparison' })).toBeVisible()
  await meter.evaluate(meter => meter.release())
  await measure('pendingReturn', start, done)
  expect(errors).toBe(0)
  expect(samples.map(sample => sample.backendParses)).toEqual([2, 2, trial.startsWith('before') ? 4 : 2])
  await writeFile(join(root, 'plan-comparison-' + trial + '.json'), JSON.stringify({ operatorsPerInput: 8000, samples }, null, 2) + '\n')
} finally {
  await meter?.evaluate(meter => meter.release()).catch(() => {})
  await app?.close()
  const target = await realpath(profile)
  if (target === profile && dirname(target) === root && /^comparison-profile-[a-zA-Z0-9]{6}$/.test(basename(target))) {
    await rm(target, { recursive: true, force: true, maxRetries: 4 })
  }
}
