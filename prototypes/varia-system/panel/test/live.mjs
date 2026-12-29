// The write panel against a real SQL Server, in a scratch database with 5,000 tables. Uses the VARIA_TEST_SQL_* variables.
import { existsSync, readFileSync } from 'node:fs'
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
let opened
/** Applies what is in the panel, and looks at the step. A step that was never applied has no file. */
const savedAs = async wanted => { await opened.hands.apply(); same(existsSync(join(folder, 'step.json')) ? saved() : {}, wanted) }
async function using(run) {
  makeProject(folder, connections)
  const panel = opened = await openPanel(folder, 'write', connections)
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
  await reach('switch', 'Keep identity')
  await press('Space')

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
  await reach('switch', 'Table lock')
  await press('Space')
  await reach('button', 'Exact SQL')
  await press('Enter')
  await reach('textbox', 'Exact SQL')
}
const filled = { Target: fixed('warehouse'), Table: fixed('dbo.Orders'), Mode: fixed('Merge'), KeepIdentity: fixed(true), Map: fixed({ OrderId: 'old_id', OrderNo: 'order_no' }), Key: fixed(['OrderNo']), BatchSize: { mode: 'variable', text: 'batchSize' }, TableLock: fixed(true) }
const sql = (text, where = database) => tool('Scratch', ['sql', where], { input: text }).trim(), script = name => readFileSync(join(here, 'tasks', name), 'utf8')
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
      await page.locator('.mapper').getByText('Connection has no value that can be used.').waitFor()
      await opened.hands.apply()
      same(savedStep(folder).described, {})
      await reach('combobox', 'Connection')
      await press('End')
      await type('e')
      await reach('button', 'Refresh the columns of Column mappings')
      await press('Enter')
      await page.locator('.mapper').getByText('master.dbo.Orders is not the name of a table.', { exact: false }).waitFor()
      await reach('combobox', 'Table', 'Shift+Tab')
      await press('ControlOrMeta+a')
      await type('dbo.Orders ')
      await press('Enter')
      await find('gridcell', /^OrderNo: /).waitFor()
      const sql = await page.evaluate(() => window.panel.ask({ id: 100_000, method: 'Sql', draft: { settings: { Table: { written: 'targetTable' }, Mode: { value: 'Add' }, Map: { value: { pairs: [] } } }, described: {}, incoming: [] } }))
      check(sql.result.text.includes('«Table: targetTable» (\n  «Column mappings: not read yet»'), sql.result.text)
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
    'the settings of a load do what the panel says, and its text is what a bulk copy sends': () => using(async panel => {
      sql("ALTER TABLE dbo.Orders ADD Note nvarchar(20) NULL CONSTRAINT Tried_Note DEFAULT N'its default'; CREATE TABLE dbo.Tried (Rows int);")
      sql('ALTER TABLE dbo.Orders ADD CONSTRAINT Tried_Amount CHECK (Amount >= 0);')
      sql('CREATE TRIGGER dbo.Tried_Trigger ON dbo.Orders AFTER INSERT AS INSERT dbo.Tried SELECT COUNT(*) FROM inserted;')
      try {
        const { page, hands: { reach, press, type, find } } = panel
        await reach('combobox', 'Connection')
        await type('warehouse')
        await reach('combobox', 'Table')
        await type('dbo.Orders')
        await press('Enter')
        await find('gridcell', /^Note: /).waitFor()
        await panel.hands.apply()
        const items = savedStep(folder).described.Map.items, all = { CheckConstraints: true, FireTriggers: true, KeepNulls: true, TableLock: false, KeepIdentity: false }
        let number = 0
        const rows = (count, more) => Array.from({ length: count }, () => ({ OrderId: 100_000 - ++number, OrderNo: `L${number}`, CustomerId: 1, Amount: 5, Note: null, ...more }))
        const load = (rows, size, on) => {
          for (const statement of ['DELETE dbo.Orders;', 'DELETE dbo.Tried;', 'ALTER TABLE dbo.Orders WITH CHECK CHECK CONSTRAINT Tried_Amount;']) sql(statement)
          try { return JSON.parse(tool('Scratch', ['load', database, String(size), Object.keys(on).filter(name => on[name]).join() || 'Default'], { env: { ...process.env, VARIA_PANEL_ROWS: JSON.stringify(rows) } })) } catch (error) { return error.message }
        }
        const fired = () => sql("SELECT CONCAT(Rows, ' ') FROM dbo.Tried;").split(' ').filter(Boolean).map(Number).toSorted((one, other) => other - one), notes = () => sql("SELECT CONCAT(COALESCE(Note, N'null'), N'; ') FROM dbo.Orders;"), trusted = () => sql("SELECT is_not_trusted FROM sys.check_constraints WHERE name = N'Tried_Amount';") === 'False'
        // The same statement, but SqlBulkCopy names the types in its own way and adds the collation of a text.
        const plain = text => text.toLowerCase().replaceAll(/ collate \w+/g, '').replaceAll(/\s|;$/g, '')
        const wrong = []
        for (const [size, change] of [[2, {}], [0, { KeepIdentity: true, TableLock: true }], [0, { CheckConstraints: false }], [0, { FireTriggers: false }], [0, { KeepNulls: false }], [0, { CheckConstraints: false, FireTriggers: false, KeepNulls: false }]]) {
          const on = { ...all, ...change }, sent = load(rows(5), size, on), pairs = ['OrderId', 'OrderNo', 'CustomerId', 'Amount', 'Note'].filter(name => name !== 'OrderId' || on.KeepIdentity).map(name => ({ to: name, from: name }))
          check(Array.isArray(sent), sent)
          const { ok, result } = await page.evaluate(draft => window.panel.ask({ id: 100_000, method: 'Sql', draft }), {
            settings: { Target: { value: 'warehouse' }, Table: { value: 'dbo.Orders' }, Mode: { value: 'Add' }, BatchSize: { value: size }, Map: { value: { pairs } }, ...Object.fromEntries(Object.entries(on).map(([name, value]) => [name, { value }])) }, described: { Map: { items } }, incoming: []
          })
          check(ok, 'The SQL did not come.')
          const statement = result.text.match(/INSERT BULK[\s\S]*?;/)[0]
          same([plain(statement)], sent.map(plain))
          // The server knows every word of it.
          sql(`SET PARSEONLY ON;\n${statement}`)
          const found = { fired: fired(), kept: notes().startsWith('null'), trusted: trusted(), first: sql('SELECT MIN(OrderId) FROM dbo.Orders;') === String(100_000 - number) }
          const wanted = { fired: !on.FireTriggers ? [] : size ? [2, 2, 1] : [5], kept: on.KeepNulls, trusted: on.CheckConstraints, first: on.KeepIdentity }
          if (JSON.stringify(found) !== JSON.stringify(wanted)) wrong.push({ change, size, found, wanted })
        }
        same(wrong, [])
        const refused = (row, on, why) => { const said = load(rows(1, row), 0, on); check(typeof said === 'string' && said.includes(why), `Not refused: ${JSON.stringify(row)}\n${said}`) }
        refused({ Amount: -1 }, all, 'Tried_Amount')
        check(Array.isArray(load(rows(1, { Amount: -1 }), 0, { ...all, CheckConstraints: false })), 'The constraint was checked.')
        // These hold whatever is switched off.
        load(rows(1), 0, {})
        refused({ OrderNo: null }, {}, 'OrderNo')
        const [row] = rows(1), twice = tool.bind(null, 'Scratch', ['load', database, '0', 'Default'], { env: { ...process.env, VARIA_PANEL_ROWS: JSON.stringify([row, row]) } })
        let said = ''
        try { twice() } catch (error) { said = error.message }
        check(said.includes('UNIQUE'), `Two rows with one number: ${said}`)

        // A merge does all three, and nothing in it can switch them off.
        for (const statement of ['DELETE dbo.Orders;', 'DELETE dbo.Tried;', 'ALTER TABLE dbo.Orders WITH CHECK CHECK CONSTRAINT Tried_Amount;']) sql(statement)
        const pairs = ['OrderNo', 'CustomerId', 'Amount', 'Note'].map(name => ({ to: name, from: name }))
        const { result } = await page.evaluate(draft => window.panel.ask({ id: 100_001, method: 'Sql', draft }), {
          settings: { Target: { value: 'warehouse' }, Table: { value: 'dbo.Orders' }, Mode: { value: 'Merge' }, Key: { value: ['OrderNo'] }, KeepIdentity: { value: false }, TableLock: { value: false }, BatchSize: { value: 0 }, Map: { value: { pairs } } }, described: { Map: { items } }, incoming: []
        })
        const merge = rows => tool('Scratch', ['run', database], { input: result.text, env: { ...process.env, VARIA_PANEL_ROWS: JSON.stringify(rows) } })
        merge(rows(3))
        same([fired(), notes(), trusted()], [[3], 'null; null; null;', true])
        let stopped = ''
        try { merge(rows(1, { Amount: -1 })) } catch (error) { stopped = error.message }
        check(stopped.includes('Tried_Amount'), `The merge took it: ${stopped}`)
      } finally { sql(script('drop-table.sql')); sql(script('make-table.sql')); sql('DROP TABLE dbo.Tried;') }
    }),
    'the scripts of the tasks take the test table away and make it again': () => {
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
      await panel.hands.apply()
      const { step, values, described } = savedStep(folder)
      same(step, 'SqlServer.WriteToSqlServer')
      const draft = {
        settings: { Target: { value: 'warehouse' }, Table: { value: 'dbo.Orders' }, Mode: { value: 'Merge' }, KeepIdentity: { value: true }, Key: { value: ['OrderNo'] }, TableLock: { value: true }, BatchSize: { written: values.BatchSize.text },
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
