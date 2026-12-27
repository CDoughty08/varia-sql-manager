// Does the three tasks in the shortest way we know and counts the keys and the clicks, twice.
//   node tasks/count.mjs panel     the new panel
//   node tasks/count.mjs studio    SSIS Studio, from the built app of this repository
// It needs VARIA_TEST_SQL_SERVER, and makes and drops a scratch database there. A click is one press of the mouse button, so
// a double click is two. Every key that goes down is one, Shift too. Both editors are open before the counting starts.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { _electron } from '@playwright/test'
import { backendReady, dialogWindow } from '../../../../scripts/fixtures/ui.mjs'
import { connectionText, remove, repository, savedStep, tool, work } from '../project.mjs'
import { check, runCases, same, until } from '../test/cases.mjs'
import { openPanel } from '../test/keyboard.mjs'
import { makePanelTask, makeStudioPackage, panelValues, studioSaved, studioValues, tasks } from './tasks.mjs'

const program = process.argv[2], { VARIA_TEST_SQL_SERVER: server, VARIA_TEST_SQL_USER: user, VARIA_TEST_SQL_PASSWORD: password } = process.env
if (!['panel', 'studio'].includes(program) || !server) { console.error('Usage: node tasks/count.mjs panel|studio, with VARIA_TEST_SQL_SERVER'); process.exit(2) }
// The rest of the arguments would choose cases.
process.argv.splice(2, 1)
const database = tool('Scratch', ['make']).trim()

/** Counts on the page itself, so that nothing that a helper does is forgotten. */
const listen = page => page.evaluate(() => {
  globalThis.counted = { keys: 0, clicks: 0 }
  addEventListener('keydown', event => { if (event.isTrusted && !event.repeat) globalThis.counted.keys++ }, true)
  addEventListener('mousedown', event => { if (event.isTrusted) globalThis.counted.clicks++ }, true)
})
const counted = page => page.evaluate(() => globalThis.counted)
/** Playwright types a capital letter without Shift. A person cannot. */
async function type(page, text) { for (const sign of text) await page.keyboard.press(/[A-Z]/.test(sign) ? `Shift+${sign}` : sign) }
/** Clicks into the text of a field, behind this many of its characters. */
async function clickBehind(field, characters) {
  const x = await field.evaluate((input, characters) => {
    const { font, letterSpacing, paddingLeft, borderLeftWidth } = getComputedStyle(input), canvas = Object.assign(document.createElement('canvas').getContext('2d'), { font, letterSpacing })
    return parseFloat(borderLeftWidth) + parseFloat(paddingLeft) + canvas.measureText(input.value.slice(0, characters)).width
  }, characters)
  await field.click({ position: { x: x + 1, y: 8 } })
  same(await field.evaluate(input => [input.selectionStart, input.selectionEnd]), [characters, characters])
}
/** From 5000 to 20000. */
async function changeBatchSize(page, field) {
  await clickBehind(field, 0)
  await page.keyboard.press('Delete')
  await type(page, '20')
}

// --- The new panel ---

const inPanel = [
  async ({ page, hands: { find } }) => {
    await find('combobox', 'Connection').click()
    await find('option', 'warehouse').click()
    await find('combobox', 'Table').click()
    await find('option', 'dbo.Orders').click()
    await find('gridcell', /^OrderNo: empty/).waitFor()
  },
  async ({ hands: { find } }) => {
    await find('gridcell', /^OrderNo: empty/).click()
    await find('option', /^order_no/).click()
    await find('radio', 'Keep the incoming numbers').click()
  },
  async ({ page, hands: { find } }) => {
    await find('switch', 'Lock the whole table').click()
    await changeBatchSize(page, find('textbox', 'Batch size'))
  }
]
async function countPanel(index, then) {
  const folder = join(work, 'count'), connections = { warehouse: connectionText({ server, database, user, password }) }
  await makePanelTask(folder, index, connections)
  const panel = await openPanel(folder, 'write', connections)
  try {
    await listen(panel.page)
    await (then ?? inPanel[index])(panel)
    const found = await counted(panel.page)
    if (!then) {
      const wanted = panelValues[index + 1]
      try { await until('the saved step', () => { try { same(savedStep(folder).values, wanted); return true } catch { return false } }, 5) } catch { same(savedStep(folder).values, wanted) }
      // Only the first task ends with something left to do, which is the second task.
      same(await panel.hands.find('radio', index === 0 ? 'Errors (1)' : 'Errors (0)').count(), 1)
    }
    return found
  } finally { await panel.close() }
}
/** Only in the new panel: from the end of the second task to a merge, and to its SQL. */
const merge = async ({ page, hands: { find } }) => {
  await find('radio', 'Merge').click()
  await find('combobox', 'Key columns').click()
  await find('option', /^OrderNo/).click()
  await find('button', 'Exact SQL').click()
  await page.locator('.text-view .view-lines').getByText('MERGE', { exact: false }).first().waitFor()
}

// --- SSIS Studio ---

const field = (page, name) => page.getByRole('textbox', { name, exact: true }), press = (page, name) => page.getByRole('button', { name, exact: true }).click()
const inStudio = [
  async page => {
    // The name has the focus when the editor opens. The list of connections is the next stop.
    await page.keyboard.press('Tab')
    // The editor loses the first change of a list or a text field (onInputCapture in SsisEditorModal.tsx draws it again too
    // early), so the key is pressed twice. The other tasks begin with a checkbox, which is not lost. When that is repaired, this check fails, and one key can go.
    await page.keyboard.press('ArrowDown')
    const connection = page.getByRole('combobox', { name: 'OLE DB Destination Connection Manager', exact: true })
    same(await connection.inputValue(), '')
    await page.keyboard.press('ArrowDown')
    same(await connection.inputValue(), 'Package.ConnectionManagers[warehouse]')
    await field(page, 'Target table name').click()
    await type(page, 'Orders')
    await page.getByRole('tab', { name: /^Column Mappings/ }).click()
    await press(page, 'Auto-Map by Name')
  },
  async page => {
    await page.getByRole('checkbox', { name: 'Keep identity', exact: true }).click()
    await page.getByRole('tab', { name: /^Column Mappings/ }).click()
    // From order_no to OrderNo.
    const target = field(page, 'Destination external column').first()
    await clickBehind(target, 0)
    await page.keyboard.press('Delete')
    await type(page, 'O')
    await clickBehind(target, 5)
    await page.keyboard.press('Delete')
    await page.keyboard.press('Delete')
    await type(page, 'N')
    same(await target.inputValue(), 'OrderNo')
  },
  async page => {
    await page.getByRole('checkbox', { name: 'Table lock (TABLOCK)', exact: true }).click()
    await changeBatchSize(page, field(page, 'Rows per batch'))
  }
]
async function countStudio() {
  const folder = join(work, 'count-studio'), file = makeStudioPackage(join(folder, 'package'), { server, database }), { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  remove(join(folder, 'profile'))
  const app = await _electron.launch({ cwd: repository, args: ['.', file], env: { ...env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: join(folder, 'profile'), VARIA_TEST_SAFE_STORAGE: 'test' }, chromiumSandbox: process.getuid?.() !== 0 })
  try {
    const page = await app.firstWindow(), counts = []
    await backendReady(page).waitFor({ timeout: 60_000 })
    await page.getByRole('button', { name: 'Open Control Flow Designer', exact: true }).click()
    await page.getByRole('tablist', { name: 'Package design surfaces' }).getByRole('tab', { name: /Data Flow/ }).click()
    const canvas = page.getByRole('application', { name: 'SSIS Data Flow Canvas' })
    await canvas.locator('canvas').first().waitFor()
    for (const index of tasks.keys()) {
      // The canvas is one picture. Its boxes stand in two columns, 146 pixels apart, with the second one in the middle.
      await until('the editor to open', async () => {
        const { x, y, width, height } = await canvas.boundingBox()
        await page.mouse.dblclick(x + width * .72, y + height / 2 + (index - 1) * 146)
        return until('a window', () => app.windows().length > 1, 2).catch(() => false)
      })
      const editor = await dialogWindow(app, 'OLE DB Destination Editor')
      await field(editor, 'OLE DB Destination Name').waitFor()
      same(await field(editor, 'OLE DB Destination Name').inputValue(), `Task ${index + 1}`)
      await until('the focus in the editor', () => field(editor, 'OLE DB Destination Name').evaluate(element => element === document.activeElement))
      await listen(editor)
      await inStudio[index](editor)
      const { keys, clicks } = await counted(editor), closed = editor.waitForEvent('close')
      await press(editor, 'Apply Changes')
      await closed
      // The last click closes the window with its counter.
      counts.push({ keys, clicks: clicks + 1 })
    }
    await page.keyboard.press('ControlOrMeta+s')
    await until('the saved package', () => { try { same(studioSaved(file, 2), studioValues[3]); return true } catch { return false } }).catch(() => {})
    for (const index of tasks.keys()) same(studioSaved(file, index), index === 0 ? { ...studioSaved(file, 0), connection: true, table: 'Orders', keepIdentity: false, to: studioValues[1].to } : studioValues[index + 1])
    return counts
    // Closing would ask about what is not saved, and nobody answers here.
  } finally { await app.evaluate(({ app }) => app.exit(0)).catch(() => {}); await app.close().catch(() => {}) }
}

// --- Both ---

async function twice(count) {
  const first = await count(), second = await count()
  same(second, first)
  return first
}
const print = (name, { keys, clicks }) => console.log(`  ${name}: ${clicks} clicks and ${keys} keys, ${clicks + keys} in all`)
try {
  await runCases(program === 'panel' ? {
    'the shortest way in the new panel, counted twice': async () => {
      const counts = await twice(async () => { const all = []; for (const index of tasks.keys()) all.push(await countPanel(index)); return all })
      counts.forEach((found, index) => print(tasks[index].name, found))
    },
    'a merge and its SQL in the new panel, counted twice': async () => print('Merge with a key, and its SQL', await twice(() => countPanel(2, merge)))
  } : {
    'the shortest way in SSIS Studio, counted twice': async () => {
      check(existsSync(join(repository, 'out/main/index.js')), 'Run npm run build:smoke first.')
      const counts = await twice(countStudio)
      counts.forEach((found, index) => print(tasks[index].name, found))
    }
  })
} finally { tool('Scratch', ['drop', database]); console.log('Dropped the scratch database') }
