// The write panel against a real SQL Server, in a scratch database with 5,000 tables. Uses the VARIA_TEST_SQL_* variables.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectionText, here, makeProject, savedStep, tool, work } from '../project.mjs'
import { check, runCases, same, until } from './cases.mjs'
import { openPanel, withoutName } from './keyboard.mjs'

const { VARIA_TEST_SQL_SERVER: server, VARIA_TEST_SQL_USER: user, VARIA_TEST_SQL_PASSWORD: password } = process.env
if (!server) { console.error('Set VARIA_TEST_SQL_SERVER.'); process.exit(1) }
const folder = join(work, 'test-live'), fixed = value => ({ mode: 'fixed', value })
const began = performance.now(), database = tool('Scratch', ['make', '5000']).trim()
console.log(`Made a scratch database with 5,002 tables in ${((performance.now() - began) / 1000).toFixed(1)} s`)
const connections = { warehouse: connectionText({ server, database, user, password }) }
const saved = () => savedStep(folder).values
const savedAs = async wanted => { try { await until('the saved step', () => { try { same(saved(), wanted); return true } catch { return false } }, 5) } catch { same(saved(), wanted) } }
async function using(run) {
  makeProject(folder, connections)
  const panel = await openPanel(folder, 'write', connections)
  try { await run(panel) } finally { await panel.close() }
  same(panel.problems, [])
}

/** The whole write panel by keyboard, up to and with the exact SQL. */
async function fill({ page, hands: { reach, press, type, retype, find }, starts }) {
  await reach('combobox', 'Connection')
  await press('ArrowDown')
  await find('option', 'warehouse').waitFor()
  await press('ArrowDown', 'Enter')
  same(await starts(), 0)
  await reach('combobox', 'Table')
  await type('orders')
  await find('option', 'dbo.Orders').waitFor()
  await press('ArrowDown', 'Enter')
  await reach('radio', 'Add')
  await press('ArrowRight')
  await reach('radio', 'The table numbers the rows')
  await press('ArrowRight')

  await reach('gridcell', /^OrderId: empty, It must get a value/)
  await press('Enter')
  await type('old')
  await find('option', /^old_id/).waitFor()
  await press('ArrowDown', 'Enter')
  await until('the focus back in the grid', () => find('gridcell', /^OrderId: filled by old_id, by hand/).evaluate(element => element === document.activeElement))
  await press('ArrowDown', 'Enter')
  await type('order_no')
  await press('Enter')
  await until('the second column', () => find('gridcell', /^OrderNo: filled by order_no, by hand/).evaluate(element => element === document.activeElement))
  check(await find('gridcell', /^AmountWithTax: empty, The table works it out/).isVisible() && await find('gridcell', /^LoadedAt: empty, gets its default/).isVisible(), 'The table does not say what it fills itself.')

  await reach('combobox', 'Key columns', 'Shift+Tab')
  await press('ArrowDown')
  await find('option', /^OrderNo/).waitFor()
  await type('OrderNo')
  await press('Enter')
  await reach('button', 'Batch size: Fixed')
  await press('Enter')
  await press('ArrowDown', 'Enter')
  await reach('combobox', 'Batch size')
  await type('batchSize')
  await press('Enter')
  await page.getByText('now 20000, from environment Test').waitFor()
  await reach('switch', 'Lock the whole table')
  await press('Space')
  await reach('button', 'Exact SQL')
  await press('Enter')
  await reach('textbox', 'Exact SQL')
}
const filled = { Target: fixed('warehouse'), Table: fixed('dbo.Orders'), Mode: fixed('Merge'), Identity: fixed('Keep'), Map: fixed({ OrderId: 'old_id', OrderNo: 'order_no' }), Key: fixed(['OrderNo']), BatchSize: { mode: 'variable', text: 'batchSize' }, LockTable: fixed(true) }
const shownText = page => page.evaluate(() => document.querySelector('.text-view .view-lines').innerText.replaceAll('\u00a0', ' '))

try {
  await runCases({
    'the whole write panel is filled with the keyboard only': () => using(async panel => {
      await fill(panel)
      await savedAs(filled)
      same(await panel.hands.find('radio', 'Errors (0)').count(), 1)
      const { count, bad } = await withoutName(panel.page)
      check(count > 20, 'The controls were not found.')
      same(bad, [])
    }),
    'every change is undone with the keyboard': () => using(async panel => {
      await fill(panel)
      const undo = panel.hands.find('button', 'Undo')
      for (let changes = 0; await undo.getAttribute('aria-disabled') !== 'true'; changes++) { check(changes < 50, 'Undo never came to an end.'); await panel.hands.press('ControlOrMeta+z') }
      await savedAs({})
    }),
    'a server with 5,000 tables gives one page at a time, and a search finds the rest': () => using(async ({ page, hands: { reach, press, type, find, retype } }) => {
      await reach('combobox', 'Connection')
      await type('warehouse')
      await reach('combobox', 'Table')
      await press('ArrowDown')
      await page.getByText('100 shown, more follow. Type to search.').waitFor()
      same(await page.getByRole('option').count(), 100)
      for (let row = 0; row < 101; row++) await press('ArrowDown')
      await page.getByText('200 shown, more follow. Type to search.').waitFor()
      const began = performance.now()
      await retype('extra_04321')
      await page.getByText('1 found').waitFor()
      console.log(`  From the first key of the search to its answer: ${(performance.now() - began).toFixed(0)} ms`)
      await press('ArrowDown', 'Enter')
      await savedAs({ Target: fixed('warehouse'), Table: fixed('dbo.Extra_04321') })
      // Its columns come without another word, because a picked table is settled.
      await find('gridcell', /^Id: empty, It must get a value/).waitFor()
    }),
    'a connection that does not exist, or a table in another database, reads no columns': () => using(async ({ page, hands: { reach, press, type, find } }) => {
      await reach('combobox', 'Connection')
      await type('warehous')
      await reach('combobox', 'Table')
      await type('master.dbo.Orders')
      await press('Enter')
      await page.getByText('Connection has no value that can be used.').waitFor()
      same(savedStep(folder).described, {})
      await reach('combobox', 'Connection')
      await press('End')
      await type('e')
      await reach('button', 'Refresh the columns of Column mapping')
      await press('Enter')
      await page.getByText('master.dbo.Orders is not the name of a table.', { exact: false }).waitFor()
      await reach('combobox', 'Table', 'Shift+Tab')
      await press('ControlOrMeta+a')
      await type('dbo.Orders ')
      await press('Enter')
      await find('gridcell', /^OrderNo: /).waitFor()
      const sql = await page.evaluate(() => window.panel.ask({ id: 100_000, method: 'Sql', draft: { settings: { Table: { written: 'targetTable' }, Mode: { value: 'Add' }, Map: { value: { pairs: [] } } }, described: {}, incoming: [] } }))
      check(sql.result.text.includes('«Table: targetTable» (\n  «Column mapping: not read yet»'), sql.result.text)
      same(sql.result.unknown, ['«Table: targetTable»'])
    }),
    'a table and a column with odd names work': () => using(async ({ hands: { reach, press, type, find } }) => {
      await reach('combobox', 'Connection')
      await type('warehouse')
      await reach('combobox', 'Table')
      await type('øya, 2026')
      await find('option', 'dbo.[Ordrelinjer på Øya, 2026]').waitFor()
      await press('ArrowDown', 'Enter')
      await find('gridcell', /^Line no\.: empty/).waitFor()
    }),
    'the scripts of the tasks take the test table away and make it again': () => {
      const sql = (text, where = database) => tool('Scratch', ['sql', where], { input: text }).trim(), script = name => readFileSync(join(here, 'tasks', name), 'utf8')
      const identity = "SELECT COALESCE((SELECT name FROM sys.identity_columns WHERE object_id = OBJECT_ID(N'dbo.Orders')), N'no table')"
      same(sql(identity), 'OrderId')
      sql(script('drop-table.sql'))
      same(sql(identity), 'no table')
      sql(script('make-table.sql'))
      same(sql(identity), 'OrderId')
      for (const name of ['make-table.sql', 'drop-table.sql']) {
        let refused = ''
        try { sql(`USE tempdb;\n${script(name)}`) } catch (error) { refused = error.message }
        check(refused.includes('This is not a scratch database.'), `${name} said: ${refused}`)
      }
    },
    'the shown SQL of a merge does what the panel says': () => using(async panel => {
      await fill(panel)
      // The editor draws only what is in view, so the text comes from the same question that the view asked.
      const { step, values, described } = savedStep(folder)
      same(step, 'SqlServer.WriteToSqlServer')
      const draft = {
        settings: { Target: { value: 'warehouse' }, Table: { value: 'dbo.Orders' }, Mode: { value: 'Merge' }, Identity: { value: 'Keep' }, Key: { value: ['OrderNo'] }, LockTable: { value: true }, BatchSize: { written: values.BatchSize.text },
          Map: { value: { pairs: [['OrderId', 'old_id'], ['OrderNo', 'order_no'], ['CustomerId', 'CustomerId'], ['Amount', 'amount'], ['Region', 'Region']].map(([to, from]) => ({ to, from })) } } },
        described: { Map: { items: described.Map.items } }, incoming: []
      }
      const { ok, result } = await panel.page.evaluate(draft => window.panel.ask({ id: 100_000, method: 'Sql', draft }), draft)
      check(ok, 'The SQL did not come.')
      const drawn = await shownText(panel.page), first = result.text.split('\n').slice(0, 6).join('\n')
      check(drawn.replaceAll(/\s+/g, ' ').includes(first.replaceAll(/\s+/g, ' ').trim()), `The view shows something else:\n${drawn}`)
      same(result.unknown, ['«Batch size: batchSize»'])
      const row = (order_no, amount, old_id) => ({ old_id, order_no, CustomerId: 7, amount, Region: null })
      const run = rows => JSON.parse(tool('Scratch', ['run', database], { input: result.text, env: { ...process.env, VARIA_PANEL_ROWS: JSON.stringify(rows) } }))
      same(run([row('A1', 10, 501), row('A2', 20, 502)]).map(item => [item.OrderNo, item.Amount]), [['A1', 10], ['A2', 20]])
      same(run([row('A2', 25, 502), row('A3', 30, 503)]).map(item => [item.OrderNo, item.Amount]), [['A1', 10], ['A2', 25], ['A3', 30]])
    })
  })
} finally { tool('Scratch', ['drop', database]); console.log('Dropped the scratch database') }
