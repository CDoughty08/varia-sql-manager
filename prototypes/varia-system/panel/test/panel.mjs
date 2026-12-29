// The panel on every system, without a database: a made-up step, a loop, a text file, an extension that is not there, one
// that leaves a mark when its code runs, one that hangs, one that answers nonsense, and a server that does not answer.
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { ExtensionProcess } from '../app/extension-process.mjs'
import { connectionText, launch, makeProject, OpenElsewhere, refresh, savedStep, steps, work } from '../project.mjs'
import { check, runCases, same, until } from './cases.mjs'
import { openPanel, withoutName } from './keyboard.mjs'

const folder = join(work, 'test'), fixed = value => ({ mode: 'fixed', value })
async function using(step, { connections = {}, more, prepare } = {}, run) {
  makeProject(folder, connections)
  prepare?.()
  const panel = await openPanel(folder, step, connections, more)
  try { await run(panel) } finally { await panel.close() }
  same(panel.problems, [])
}
const saved = () => existsSync(join(folder, 'step.json')) ? savedStep(folder).values : undefined
const savedAs = async wanted => { try { await until('the saved step', () => { try { same(saved(), wanted); return true } catch { return false } }, 5) } catch { same(saved(), wanted) } }

/** Every setting of the made-up step, filled with the keyboard. */
async function fillLabels({ hands: { reach, press, type, retype, find } }) {
  await reach('combobox', 'Printer')
  await press('ArrowDown')
  await find('option', /^Printer 001/).waitFor()
  // The second page comes when the first one ends.
  for (let row = 0; row < 101; row++) await press('ArrowDown')
  await find('option', /^Printer 101/).waitFor()
  await until('the first row of the second page', async () => await find('option', /^Printer 101/).getAttribute('data-active') === 'true')
  await press('ArrowDown', 'Enter')

  await reach('combobox', 'Paper')
  await type('R')
  await reach('switch', 'Cut after each label')
  await press('Space')
  same(await (await reach('textbox', 'Greeting')).inputValue(), 'Vi ses på Øya')
  await retype('Takk')
  await reach('textbox', 'Template')
  await type('[1]')

  await reach('button', 'Refresh the columns of What is printed where')
  await press('Enter')
  await reach('gridcell', /^Name: filled by Name, by name/)
  await press('ArrowDown', 'Enter')
  await type('Reg')
  await find('option', /^Region/).waitFor()
  await press('ArrowDown', 'Enter')
  await until('the focus back in the grid', () => find('gridcell', /^Street: filled by Region, by hand/).evaluate(element => element === document.activeElement))

  await reach('combobox', 'Sort by')
  await press('ArrowDown')
  await find('option', /^Name/).waitFor()
  await press('ArrowDown', 'Enter')

  await reach('button', 'Give up after: Fixed')
  await press('Enter')
  await press('ArrowDown', 'ArrowDown', 'Enter')
  // The code box has the focus at once.
  await until('the focus in the code box', () => find('textbox', 'Give up after, C#').evaluate(element => element === document.activeElement))
  await press('ControlOrMeta+a')
  await type('limit * 2')
  await reach('textbox', 'Copies')
  await retype('3')
}
const filled = {
  Printer: fixed('Printer 102'), Paper: fixed('Roll'), Cut: fixed(false), Greeting: fixed('Takk'), Template: fixed('[1]'), Places: fixed({ Street: 'Region' }), SortBy: fixed(['Name']),
  GiveUp: { mode: 'code', text: 'limit * 2' }, Copies: fixed('3')
}

/** Every setting of the loop, filled with the keyboard. */
async function fillLoop({ hands: { reach, press, type, retype, find } }) {
  await reach('combobox', 'Loop over')
  await press('ArrowDown')
  await find('option', /^files/).waitFor()
  await press('ArrowDown', 'Enter')
  await reach('textbox', 'Call each one')
  await retype('file')
  await reach('textbox', 'Key, C#')
  await type('file.Path')
  await reach('textbox', 'At the same time')
  await retype('4')
  await reach('radio', 'Stop the loop')
  await press('ArrowRight')
  await reach('textbox', 'Failures allowed')
  await type('5')
  await reach('textbox', 'Time limit for one')
  await type('10 min')
  await reach('radio', 'Only what is missing')
  await press('ArrowRight')
}
const filledLoop = {
  Items: { mode: 'variable', text: 'files' }, Item: fixed('file'), Key: { mode: 'code', text: 'file.Path' }, AtOnce: fixed('4'), Failure: fixed('KeepGoing'), MostFailures: fixed('5'), Limit: fixed('10 min'), Retry: fixed('Everything')
}

const focused = (what, locator) => until(`the focus on ${what}`, () => locator.evaluate(element => element === document.activeElement))
/** Picks a file, reads the names of its columns, and gives them types. All with the keyboard. */
async function fillFile({ hands: { reach, press, type, retype, find } }, file) {
  await reach('combobox', 'Connection')
  await press('ArrowDown')
  await find('option', 'landing').waitFor()
  await press('ArrowDown', 'Enter')
  await reach('combobox', 'File')
  await type(file)
  await find('option', file).waitFor()
  await press('ArrowDown', 'Enter')
  await reach('textbox', 'Other lines start with')
  await type('TRAILER')
  await reach('button', 'Read the names from the file')
  await press('Enter')
  await find('gridcell', 'Name of OrderNo: OrderNo').waitFor()
  await reach('gridcell', 'Name of OrderNo: OrderNo', 'Shift+Tab')
  await press('ArrowRight')
  for (const [name, wanted] of [['Customer', 'int'], ['Amount', 'decimal(12,2)'], ['OrderDate', 'date']]) {
    await press('ArrowDown', 'Enter')
    await find('combobox', `Type of ${name}`).waitFor()
    await retype(wanted)
    await press('Enter')
    await focused(`the type of ${name}`, find('gridcell', `Type of ${name}: ${wanted}`))
  }
  await press('ArrowRight', 'Enter')
  await find('textbox', 'Looks like of OrderDate').waitFor()
  await type('dd.MM.yyyy')
  await press('Enter')
  await focused('how the date looks', find('gridcell', 'Looks like of OrderDate: dd.MM.yyyy'))
}
const filledFile = file => ({
  Folder: fixed('landing'), Path: fixed(file), OtherLines: fixed('TRAILER'),
  Columns: fixed([{ name: 'OrderNo', type: 'text' }, { name: 'Customer', type: 'int' }, { name: 'Amount', type: 'decimal(12,2)' }, { name: 'OrderDate', type: 'date', format: 'dd.MM.yyyy' }, { name: 'Note', type: 'text' }])
})
/** The rows of the sample as they are drawn, once it has read the lines with the settings as they are now. */
async function sampleOf(page, wanted) {
  // An older sample stays on the screen until the new one is here, and it may say the same.
  await page.locator('.sample', { has: page.locator('.sample-lines:not([data-old])') }).getByText(wanted, { exact: true }).waitFor()
  return page.locator('.sample tbody tr').evaluateAll(rows => rows.map(row => [...row.children].map(cell => cell.textContent)))
}
const undoAll = async ({ press, find }) => {
  let changes = 0
  for (; await find('button', 'Undo').getAttribute('aria-disabled') !== 'true'; changes++) { check(changes < 50, 'Undo never came to an end.'); await press('ControlOrMeta+z') }
  return changes
}
const redoAll = async ({ press, find }) => { while (await find('button', 'Redo').getAttribute('aria-disabled') !== 'true') await press('ControlOrMeta+y') }
const names = async (page, where) => { const { count, bad } = await withoutName(page); check(count > 5, `Only ${count} controls were found ${where}.`); same([where, ...bad], [where]) }

/** The write panel with a table that was read before, so it needs no database. */
const column = (name, type, more) => ({ name, type, ...more })
const orders = [column('OrderId', 'int', { openIf: { setting: 'KeepIdentity', value: 'true', otherwise: 'The table numbers it' } }), column('OrderNo', 'nvarchar(20)'), column('CustomerId', 'int'), column('Region', 'nvarchar(40)', { whenEmpty: 'NULL' }), column('Total', 'int', { closed: 'The table works it out' })]
const withTable = values => ({
  connections: { warehouse: 'nothing' },
  prepare: () => writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.write, values: { Target: fixed('warehouse'), Table: fixed('dbo.Orders'), ...values }, described: { Map: { for: '["warehouse","dbo.Orders"]', items: orders } } }))
})
/** The text of an open view, once it is not an old one any more. */
async function viewText(page) {
  await page.locator('.text-view-text:not([data-old]) .view-lines').waitFor()
  return page.evaluate(() => [...document.querySelectorAll('.text-view .view-line')].sort((one, other) => parseFloat(one.style.top) - parseFloat(other.style.top)).map(line => line.innerText.replaceAll('\u00a0', ' ')).join('\n'))
}
const viewSays = async (page, wanted) => { let text; try { await until('the text', async () => (text = await viewText(page)).includes(wanted), 10) } catch { throw new Error(`Not in the text: ${wanted}\n${text}`) } return text }

await runCases({
  'the header says what is missing, and leads to it': () => using('write', withTable({}), async ({ page, hands: { find, press, reach } }) => {
    const left = page.getByRole('group', { name: 'What is left to do' }), top = () => page.locator('.panel-rows').evaluate(rows => rows.getBoundingClientRect().top), before = await top()
    await left.getByText('Column mappings, OrderNo: It must get a value.', { exact: true }).waitFor()
    await left.getByText('4 incoming columns are not used: order_no, amount, old_id, Name', { exact: true }).waitFor()
    // The place itself says it in words too, and looks like a list that opens.
    const cell = find('gridcell', 'OrderNo: empty, It must get a value. Choose a column')
    check(await cell.getByText('Choose a column').isVisible() && await cell.getByText('It must get a value.').isVisible(), 'The empty column does not say what to do.')
    same(await cell.getAttribute('aria-haspopup'), 'listbox')
    check(await page.getByText('Incoming columns that are not used').isVisible(), 'The incoming columns have no place of their own.')
    // By mouse.
    await find('button', 'Go to OrderNo').click()
    await focused('the column', cell)
    await cell.click()
    await find('option', /^order_no/).click()
    await left.getByText('Nothing is missing or wrong').waitFor()
    same([await top(), await find('button', 'Go to OrderNo').count(), await find('gridcell', /^order_no: comes in/).count()], [before, 0, 0])
    // By keyboard, also when a filter hides the row.
    await press('ControlOrMeta+z')
    await reach('radio', 'All', 'Shift+Tab')
    await press('ArrowRight')
    await reach('button', 'Go to OrderNo')
    await press('Enter')
    await focused('the column', cell)
    check(await find('radio', 'All').isChecked(), 'The filter still hides the rest.')
  }),

  'an incoming column that is not used can be sent to its place': () => using('labels', {}, async ({ page, hands: { find, press, reach, type } }) => {
    const left = page.getByRole('group', { name: 'What is left to do' })
    await left.getByText('Which incoming columns are used is not known yet').waitFor()
    await find('button', 'Go to Printer').click()
    await focused('the setting', find('combobox', 'Printer'))
    await press('Escape')
    await reach('button', 'Refresh the columns of What is printed where')
    await press('Enter')
    await left.getByText('5 incoming columns are not used: order_no, CustomerId, amount, Region, old_id').waitFor()
    await reach('button', 'Go to order_no', 'Shift+Tab')
    await press('Enter')
    const unused = name => find('gridcell', `${name}: comes in and is not used. Choose where it goes`)
    await focused('the incoming column', unused('order_no'))
    await press('Enter')
    await find('combobox', 'Column that order_no fills').waitFor()
    // Empty ones first, and never one that the printer fills itself.
    await find('option', /^Street/).waitFor()
    same((await page.locator('.combo-popup [role="option"]').allInnerTexts()).map(text => text.replace(/\s+/g, ' ')), ['Street empty', 'Remark empty', 'Name now filled by Name'])
    await press('ArrowDown', 'Enter')
    await focused('the column that it fills', find('gridcell', 'Street: filled by order_no, by hand'))
    await savedAs({ Places: fixed({ Street: 'order_no' }) })
    // A name that is not there changes nothing, and a typed one may have other letters.
    await unused('Region').click()
    await type('nowhere')
    await press('Enter')
    await focused('the incoming column', unused('Region'))
    await press('Enter')
    await type('remark')
    await press('Enter')
    await savedAs({ Places: fixed({ Street: 'order_no', Remark: 'Region' }) })
  }),

  'the header leads to a wrong row in a list of columns': () => using('file', {
    prepare: () => writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.file, described: {}, values: { ...filledFile('orders.csv'), Columns: fixed([{ name: 'One', type: 'text' }, { name: 'Two', type: 'nonsense' }]) } }))
  }, async ({ page, hands: { find } }) => {
    await find('button', 'Go to Two').click()
    await focused('the wrong column', find('gridcell', /^Name of Two: /))
    // Nothing here takes the incoming columns.
    same(await page.locator('.panel-need').count(), 1)
  }),

  'each setting of a load stands in its exact text': () => using('write', withTable({ Map: fixed({ OrderNo: 'order_no' }) }), async ({ page, hands: { find, reach, retype } }) => {
    await find('button', 'Exact SQL').click()
    const text = await viewSays(page, 'WITH (KEEP_NULLS, CHECK_CONSTRAINTS, FIRE_TRIGGERS)')
    check(text.includes('Once for each batch of 5000 rows') && !text.includes('[OrderId]'), text)
    for (const [name, wanted] of [['Check constraints', 'WITH (KEEP_NULLS, FIRE_TRIGGERS)'], ['Fire triggers', 'WITH (KEEP_NULLS)'], ['Table lock', 'WITH (KEEP_NULLS, TABLOCK)'], ['Keep nulls', 'WITH (TABLOCK)']]) { await find('switch', name).click(); await viewSays(page, wanted) }
    await find('switch', 'Table lock').click()
    await until('the text without options', async () => !(await viewText(page)).includes('WITH ('))
    // Until then it takes nothing, and names the setting that opens it.
    await find('gridcell', 'OrderId: empty, The table numbers it. Keep identity decides this').waitFor()
    await find('switch', 'Keep identity').click()
    // Its incoming column has another name here.
    await find('gridcell', /^OrderId: empty, It must get a value/).click()
    await find('option', /^old_id/).click()
    check(!(await viewSays(page, '[OrderId] int')).includes('KEEPIDENTITY'), 'The server refuses this word there.')
    await reach('textbox', 'Batch size')
    await retype('0')
    await viewSays(page, 'Once, with all rows in one batch')
    same(await find('radio', 'Errors (0)').count(), 1)
    check((await page.locator('[data-field="setting-BatchSize"] .property-field-description').textContent()).includes('With 0, all rows go in one batch. Whatever the number, the load is committed once'), 'The help does not say what 0 does.')
    // A merge has no such switches, and says why.
    await find('radio', 'Merge').click()
    await page.getByText('A merge always checks constraints, fires triggers and keeps nulls', { exact: false }).waitFor()
    for (const name of ['Check constraints', 'Fire triggers', 'Keep nulls']) same([name, await find('switch', name).count()], [name, 0])
    await viewSays(page, 'Once, with all rows in one batch. @rows is')
    await find('radio', 'Replace').click()
    same(await find('switch', 'Fire triggers').count(), 1)
  }),

  'a text that is being made again says at once that it is old': () => using('labels', {}, async ({ app, page, hands: { find, reach, type } }) => {
    const view = page.locator('.text-view'), says = view.locator('.unseen'), state = view.locator('.text-view-state')
    await find('button', 'What the printer gets').click()
    await viewSays(page, 'not chosen yet')
    same([await says.textContent(), await state.textContent()], ['', ''])
    // From here the extension answers only when the test lets it.
    await app.evaluate(() => {
      const { extension } = globalThis, ask = extension.ask.bind(extension)
      globalThis.questions = 0
      extension.ask = async question => { globalThis.questions++; await new Promise(done => { globalThis.answer = done }); return ask(question) }
    })
    await reach('textbox', 'Give up after', 'Shift+Tab')
    await page.keyboard.press('End')
    // Read in the page right after the key, because later proves nothing.
    await page.evaluate(() => { globalThis.after = undefined; document.addEventListener('input', () => requestAnimationFrame(() => { globalThis.after = [document.querySelector('.text-view-text').hasAttribute('data-old'), document.querySelector('.text-view .unseen').textContent] })) })
    await type('s')
    await until('the next picture', () => page.evaluate(() => globalThis.after !== undefined))
    // Only a long wait is told to a screen reader, and once.
    same(await page.evaluate(() => globalThis.after), [true, ''])
    same(await state.textContent(), 'Updating. This is still the old text')
    check(await view.getByText('not chosen yet', { exact: false }).first().isVisible(), 'The old text is gone.')
    same(await find('textbox', 'What the printer gets, old text').count(), 1)
    await until('the word for a screen reader', async () => await says.textContent() === 'What the printer gets is being updated')
    await until('the question', () => app.evaluate(() => globalThis.questions > 0))
    await app.evaluate(() => globalThis.answer())
    await until('the new text', async () => await state.textContent() === 'Updated')
    same([await says.textContent(), await view.locator('[data-old]').count(), await app.evaluate(() => globalThis.questions)], ['What the printer gets is updated', 0, 1])
  }),

  'a picked value is in the exact text at once': () => using('write', withTable({}), async ({ app, page, hands: { find } }) => {
    await find('button', 'Exact SQL').click()
    await viewSays(page, 'INSERT BULK')
    const change = (press, wanted) => page.evaluate(([press, wanted]) => new Promise(done => {
      const text = () => document.querySelector('.text-view .view-lines').innerText.replaceAll('\u00a0', ' '), began = performance.now()
      new MutationObserver((_, all) => { if (text().includes('TABLOCK') === wanted && !document.querySelector('.text-view-text[data-old]')) { all.disconnect(); done(performance.now() - began) } }).observe(document.querySelector('.text-view'), { subtree: true, childList: true, characterData: true, attributes: true })
      document.getElementById(press).click()
    }), [press, wanted])
    const times = []
    for (let time = 0; time < 9; time++) times.push(await change('setting-TableLock', time % 2 === 0))
    times.sort((one, other) => one - other)
    console.log(`  From a click on a switch to the new text: ${times[4].toFixed(0)} ms in the middle of nine, ${times[8].toFixed(0)} ms at the longest`)
    // After a minute without a question the process of the extension is ended, and the next one starts it again.
    await app.evaluate(() => globalThis.extension.stop())
    console.log(`  The same when the process of the extension has to start first: ${(await change('setting-TableLock', false)).toFixed(0)} ms`)
    // It once waited 300 ms before it even asked.
    check(times[0] < 300, `The quickest took ${times[0].toFixed(0)} ms.`)
  }),

  'a made-up step is filled with the keyboard only': () => using('labels', {}, async panel => { await fillLabels(panel); await savedAs(filled) }),

  'every change is undone and redone with the keyboard': () => using('labels', {}, async panel => {
    await fillLabels(panel)
    await savedAs(filled)
    const { press, find } = panel.hands, undo = find('button', 'Undo'), redo = find('button', 'Redo')
    let changes = 0
    for (; await undo.getAttribute('aria-disabled') !== 'true'; changes++) { check(changes < 50, 'Undo never came to an end.'); await press('ControlOrMeta+z') }
    await savedAs({})
    // One for each setting, and one more for the change to C#.
    same(changes, 10)
    while (await redo.getAttribute('aria-disabled') !== 'true') await press('ControlOrMeta+y')
    await savedAs(filled)
  }),

  'a loop is filled, undone and redone with the keyboard only, and runs no code': () => using('loop', {}, async panel => {
    const { page, hands, starts } = panel
    await names(page, 'in the new loop')
    await fillLoop(panel)
    await savedAs(filledLoop)
    same(await hands.find('radio', 'Errors (0)').count(), 1)
    await names(page, 'in the loop')
    same(await undoAll(hands), 8)
    await savedAs({})
    await redoAll(hands)
    await savedAs(filledLoop)
    same(await starts(), 0)
  }),

  'a loop takes only a list, and a name that is free': () => using('loop', {}, async ({ page, hands: { reach, press, type, retype, find } }) => {
    const says = async text => { await page.locator('.panel-rows').getByText(text).waitFor() }
    await says('Pick a variable.')
    await reach('combobox', 'Loop over')
    await press('ArrowDown')
    await find('option', /^regions/).waitFor()
    same(await page.getByRole('option').count(), 2)
    await type('batchSize')
    await press('Enter')
    await says('batchSize is of type int. list is needed here.')
    await reach('textbox', 'Call each one')
    await retype('regions')
    await says('There is already a variable called regions.')
    await retype('2nd')
    await says('Write a name with letters, digits and _ that does not start with a digit.')
    for (const word of ['class', 'foreach', 'int']) {
      await retype(word)
      await says(`${word} is a word of C# itself. Write another name.`)
    }
    // This one is a word only in some places.
    await retype('record')
    await savedAs({ Items: { mode: 'variable', text: 'batchSize' }, Item: fixed('record') })
    same(await page.getByText('is a word of C# itself').count(), 0)
    same(await find('button', /^Key: /).count(), 0)
    await reach('button', 'Loop over: Variable')
    await press('Enter')
    await find('menuitemradio', /^Variable/).waitFor()
    same(await page.getByRole('menuitemradio').count(), 2)
  }),

  'a text file is filled, undone and redone with the keyboard only': () => using('file', {}, async panel => {
    const { page, hands } = panel
    await names(page, 'in the new text file')
    await fillFile(panel, 'orders.csv')
    await savedAs(filledFile('orders.csv'))
    same(await sampleOf(page, '5 rows, 0 errors'), [
      ['1', 'OrderNo;Customer;Amount;OrderDate;Note', 'header'],
      ['2', 'A-1001;17;1234,50;03.11.2026;', 'A-1001', '17', '1234.50', '2026-11-03', 'null'],
      ['3', 'A-1002;4;99,00;03.11.2026;"Ring først; porten er låst"', 'A-1002', '4', '99.00', '2026-11-03', 'Ring først; porten er låst'],
      ['4', 'A-1003;17;0,75;04.11.2026;""', 'A-1003', '17', '0.75', '2026-11-04', 'empty text'],
      ['5', 'A-1004;203;18250,00;05.11.2026;"To linjer\ni samme felt"', 'A-1004', '203', '18250.00', '2026-11-05', 'To linjer\ni samme felt'],
      ['7', 'A-1005;8;-40,00;05.11.2026;Retur', 'A-1005', '8', '-40.00', '2026-11-05', 'Retur'],
      ['8', 'TRAILER;5;;;', 'not a row']
    ])
    same(await hands.find('radio', 'Errors (0)').count(), 1)
    await names(page, 'in the text file')
    await hands.press('Enter')
    await hands.find('textbox', 'Looks like of OrderDate').waitFor()
    await names(page, 'in the list of columns')
    await hands.press('Escape')
    // The connection, the file, the other lines, the names from the file as one, three types, and how the date looks.
    same(await undoAll(hands), 8)
    await savedAs({})
    await redoAll(hands)
    await savedAs(filledFile('orders.csv'))
    // The lines were read with these settings before, so nothing is asked again.
    same((await sampleOf(page, '5 rows, 0 errors')).length, 7)
    same(await page.getByText('These lines were read with other settings.').count(), 0)
  }),

  'the sample shows a broken line as an error beside its raw text': () => using('file', {}, async panel => {
    const { page, hands: { reach, press } } = panel
    await fillFile(panel, 'broken.csv')
    same(await sampleOf(page, '2 rows, 7 errors'), [
      ['1', 'OrderNo;Customer;Amount;OrderDate;Note', 'header'],
      ['2', 'B-2001;17;120,00;03.11.2026;Fine', 'B-2001', '17', '120.00', '2026-11-03', 'Fine'],
      ['3', 'B-2002;4;99.00;03.11.2026;A point instead of a comma', 'Amount: "99.00" is not a number.'],
      ['4', 'B-2003;17;45,00;31.11.2026;There is no such day', 'OrderDate: "31.11.2026" is not a date like dd.MM.yyyy.'],
      ['5', 'B-2004;203;12,00', 'The line has 3 values, and 5 are expected.'],
      ['6', 'B-2005;8;15,00;05.11.2026;"The quote is never closed', 'A quote is opened and never closed.'],
      ['7', 'B-2006;8;1,999;05.11.2026;Three decimals', 'Amount: "1,999" has more than 2 decimals.'],
      ['8', 'B-2007;x;10,00;05.11.2026;A customer that is no number', 'Customer: "x" is not a whole number.'],
      ['9', 'B-2008;8;20,00;05.11.2026;Bl\ufffd is not UTF-8 here', 'The bytes E5 do not fit the encoding.'],
      ['10', 'B-2009;8;25,00;05.11.2026;Fine again', 'B-2009', '8', '25.00', '2026-11-05', 'Fine again']
    ])
    await reach('button', 'Next error')
    await press('Enter')
    check(await page.locator('.sample tr[data-error]').first().evaluate(row => row === document.activeElement), 'The first error has not the focus.')
    // Another way to read them changes the rows at once.
    await reach('radio', 'Error row', 'Shift+Tab')
    await press('ArrowRight')
    const filled = (await sampleOf(page, '3 rows, 6 errors'))[4]
    same(filled, ['5', 'B-2004;203;12,00', 'B-2004', '203', '12.00', 'null', 'null'])
    await reach('radio', 'UTF-8', 'Shift+Tab')
    await press('ArrowRight')
    same((await sampleOf(page, '4 rows, 5 errors'))[8].at(-1), 'Blå is not UTF-8 here')
  }),

  'a line like the last one is a row in the middle of a file': () => using('file', {
    prepare: () => {
      const row = 'A-1;1;1,00;03.11.2026;', header = 'OrderNo;Customer;Amount;OrderDate;Note'
      writeFileSync(join(folder, 'files/middle.csv'), [header, row, 'TRAILER-hitch;notanumber', row, 'TRAILER;1', 'TRAILER;2', ''].join('\n'))
      // The sample ends with the line that looks like the last one, and a row follows.
      writeFileSync(join(folder, 'files/long.csv'), [header, ...Array(198).fill(row), 'TRAILER;198', row].join('\n'))
      writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.file, described: {}, values: filledFile('middle.csv') }))
    }
  }, async ({ page, hands: { reach, press, retype } }) => {
    await reach('button', 'Read First lines again')
    await press('Enter')
    const lines = await sampleOf(page, '2 rows, 1 error')
    same(lines.slice(2).map(line => [line[0], line.at(-1)]), [['3', 'The line has 2 values, and 5 are expected.'], ['4', 'null'], ['5', 'not a row'], ['6', 'not a row']])
    await reach('combobox', 'File', 'Shift+Tab')
    await retype('long.csv')
    await press('Tab')
    same((await sampleOf(page, '198 rows, 0 errors')).at(-1), ['200', 'TRAILER;198', 'not a row, unless rows follow'])
  }),

  'a mark cannot be used for decimals and for thousands': () => using('file', {
    prepare: () => writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.file, described: {}, values: { ...filledFile('orders.csv'), ThousandsMark: fixed('Comma') } }))
  }, async ({ page, hands: { reach, press } }) => {
    await reach('button', 'Read First lines again')
    await press('Enter')
    await page.locator('.sample').getByText('The decimal mark and the thousands mark are the same sign.').waitFor()
  }),

  'the button that reads the names keeps what was settled': () => using('file', {
    prepare: () => writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.file, described: {}, values: { Folder: fixed('landing'), Path: fixed('orders.csv'), Columns: fixed([{ name: 'amount', type: 'decimal(9,2)' }, { name: 'Customer', type: 'nonsense' }, { name: 'Gone', type: 'int' }]) } }))
  }, async ({ page, hands: { reach, press, find } }) => {
    await find('radio', 'Errors (1)').waitFor()
    await reach('button', 'Read the names from the file')
    await press('Enter')
    await page.getByText('The file has 5 columns, and 3 of them are new here. It does not have Gone.').waitFor()
    const text = name => ({ name, type: 'text' })
    same(saved().Columns, fixed([text('OrderNo'), { name: 'Customer', type: 'nonsense' }, { name: 'amount', type: 'decimal(9,2)' }, text('OrderDate'), text('Note'), { name: 'Gone', type: 'int' }]))
    await page.locator('.sample').getByText('The header of the file has no column Gone.').waitFor()
  }),

  'undo takes back the typing in a cell before it takes back a change': () => using('labels', {}, async ({ hands: { reach, press, type, retype, find } }) => {
    await reach('button', 'Refresh the columns of What is printed where')
    await press('Enter')
    await reach('textbox', 'Copies')
    await retype('4')
    await reach('gridcell', /^Name: filled by Name/)
    await press('ArrowDown', 'Enter')
    await type('re')
    const cell = find('combobox', 'Column that fills Street')
    for (let times = 0; await cell.inputValue() !== ''; times++) { check(times < 5, 'The typing stayed.'); await press('ControlOrMeta+z') }
    await press('Escape')
    await savedAs({ Copies: fixed('4') })
    await press('ControlOrMeta+z')
    await savedAs({})
  }),

  'undo closes what is open for the old value, and leaving it writes nothing': () => using('labels', {}, async ({ page, hands: { reach, press, type, find } }) => {
    const popup = page.locator('.combo-popup'), closed = what => until(`${what} to close`, async () => await popup.count() === 0, 5)
    await reach('combobox', 'Printer')
    await type('zz')
    await popup.getByText('Nothing found').waitFor()
    await press('ControlOrMeta+z')
    await closed('the list')
    same(await find('combobox', 'Printer').inputValue(), '')
    await press('ArrowDown')
    await find('option', /^Printer 001/).waitFor()

    await reach('button', 'Refresh the columns of What is printed where')
    await press('Enter')
    await reach('gridcell', /^Name: filled by Name/)
    await press('ArrowDown', 'Enter')
    await type('Region')
    await press('Enter')
    await until('the focus back in the grid', () => find('gridcell', /^Street: filled by Region/).evaluate(element => element === document.activeElement))
    await press('Enter')
    await find('combobox', 'Column that fills Street').waitFor()
    await press('ControlOrMeta+z')
    await closed('the cell')
    await until('the focus on the cell', () => find('gridcell', /^Street: empty/).evaluate(element => element === document.activeElement), 5)
    await press('Tab')

    await reach('combobox', 'Sort by')
    await type('Name')
    await press('Enter', 'ArrowDown')
    await popup.waitFor()
    await press('ControlOrMeta+z')
    await closed('the list of columns')
    await press('Tab')
    await savedAs({})
  }),

  'columns that could not be read count as an error': () => using('write', { connections: { warehouse: 'Server=nothing' } }, async ({ page, hands: { reach, press, type, find } }) => {
    await reach('combobox', 'Connection')
    await type('warehouse')
    await reach('combobox', 'Table')
    // The extension refuses this name before it calls a server.
    await type('master.dbo.Nope')
    await press('Tab')
    const message = page.locator('.mapper').getByRole('alert')
    await message.waitFor()
    await reach('radio', 'All', 'Shift+Tab')
    await press('ArrowRight', 'ArrowRight')
    check(await find('radio', 'Errors (1)').isChecked(), 'The error is not counted.')
    check(await message.isVisible() && await page.getByText('No errors.').count() === 0, 'The filter hides the row.')
  }),

  'a view opens where it can be seen, and says which value is not valid': () => using('write', {}, async ({ app, page, hands: { reach, press, retype } }) => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(620, 600))
    await until('the small window', () => page.evaluate(() => innerHeight === 600))
    await reach('textbox', 'Batch size')
    await retype('-1')
    await reach('button', 'Exact SQL')
    await press('Enter')
    await page.locator('.text-view .view-lines').getByText('Batch size: -1 is not valid').first().waitFor()
    const [view, rows] = await page.evaluate(() => ['.text-view', '.panel-rows'].map(name => { const { top, bottom } = document.querySelector(name).getBoundingClientRect(); return { top, bottom } }))
    check(view.top >= rows.top - 1 && view.bottom <= rows.bottom + 1, `The view is at ${JSON.stringify(view)} and the rows are at ${JSON.stringify(rows)}.`)
  }),

  'a column typed by hand keeps its place when it goes and when the columns are read': () => using('labels', {}, async ({ hands: { reach, press, type, find } }) => {
    await reach('textbox', 'Name of a column for What is printed where')
    await type('Foo')
    await press('Enter')
    await type('street')
    await press('Enter')
    await reach('gridcell', /^Foo: /, 'Shift+Tab')
    await press('Delete')
    await until('the focus on the next row', () => find('gridcell', /^street: /).evaluate(element => element === document.activeElement))
    await press('Delete')
    await until('the focus in the field', () => find('textbox', 'Name of a column for What is printed where').evaluate(element => element === document.activeElement))
    await press('ControlOrMeta+z')
    await find('gridcell', /^street: /).waitFor()
    await reach('button', 'Refresh the columns of What is printed where', 'Shift+Tab')
    await press('Enter')
    // The table spells it in another way, and it is the same column.
    await find('gridcell', /^Street: /).waitFor()
    same(await find('gridcell', /^street: /).count(), 0)
  }),

  'a time that cannot be read does not become zero in C#': () => using('labels', {}, async ({ hands: { reach, press, retype } }) => {
    await reach('textbox', 'Give up after')
    await retype('5 minutes')
    await reach('button', 'Give up after: Fixed')
    await press('Enter', 'ArrowDown', 'ArrowDown', 'Enter')
    await savedAs({ GiveUp: { mode: 'code', text: '' } })
  }),

  'fast typing in a code box loses nothing': () => using('labels', {}, async ({ page, hands: { reach } }) => {
    await reach('textbox', 'Template')
    // On a slow machine the next key comes before React has drawn the last one. Its work waits in messages.
    await page.evaluate(() => { const { postMessage } = MessagePort.prototype; MessagePort.prototype.postMessage = function (...message) { setTimeout(() => postMessage.apply(this, message), 30) } })
    const text = 'limit * 2 + pages / 3'
    await page.keyboard.type(text, { delay: 10 })
    await savedAs({ Template: fixed(text) })
  }),

  'typing goes on where undo or redo changed the text': () => using('labels', {}, async ({ page, hands: { reach, press, type } }) => {
    const undo = 'ControlOrMeta+z', redo = 'ControlOrMeta+y', values = {}
    // What is typed after the field was left and entered again is a change of its own.
    const again = async (...keys) => { await press('Tab', 'Shift+Tab', 'ArrowRight', ...keys) }
    for (const [role, label, id] of [['textbox', 'Template', 'Template'], ['textbox', 'Greeting', 'Greeting'], ['combobox', 'Printer', 'Printer']]) {
      const holds = async text => { values[id] = fixed(text); await savedAs(values) }
      await reach(role, label)
      await press('ControlOrMeta+a')
      await type('(abc)')
      await press('Escape')
      await again()
      await type(' bad')
      await press(undo)
      await type(' good')
      await holds('(abc) good')
      // In the middle, and with the character that stands behind the caret.
      await again(...Array(6).fill('ArrowLeft'))
      await type(')')
      await press(undo)
      await type('d')
      await holds('(abcd) good')
      await press(undo, redo)
      await type('e')
      await holds('(abcde) good')
    }

    // Undo brings the whole code box back.
    await reach('button', 'Greeting: Fixed', 'Shift+Tab')
    await press('Enter', 'ArrowDown', 'ArrowDown', 'Enter')
    const focused = what => until(`the focus in ${what}`, () => page.evaluate(what => document.activeElement?.getAttribute('aria-label') === what || document.activeElement?.id === what, what))
    await focused('Greeting, C#')
    await press('ControlOrMeta+a')
    await type('a')
    await reach('button', 'Greeting: C#')
    await press('Enter', 'ArrowUp', 'ArrowUp', 'Enter')
    await focused('setting-Greeting')
    await press(undo)
    await focused('Greeting, C#')
    await type(' + b')
    await savedAs({ ...values, Greeting: { mode: 'code', text: 'a + b' } })
  }),

  'every control has a role and a name': () => using('labels', {}, async ({ page, hands: { reach, press, find } }) => {
    await names(page, 'in the new panel')
    await reach('combobox', 'Printer')
    await press('ArrowDown')
    await find('option', /^Printer 001/).waitFor()
    await names(page, 'with an open list')
    await press('Escape')
    await page.keyboard.type('broken')
    await page.getByRole('main').getByRole('alert').waitFor()
    await names(page, 'with a list that failed')
    await reach('button', 'Try again')
    await press('Escape')
    await reach('button', 'Paper: Fixed')
    await press('Enter')
    await find('menuitemradio', /^Variable/).waitFor()
    await names(page, 'with an open menu')
    await press('ArrowDown', 'Enter')
    await reach('button', 'Refresh the columns of What is printed where')
    await press('Enter')
    await reach('gridcell', /^Name: /)
    await press('ArrowDown', 'Enter')
    await find('combobox', 'Column that fills Street').waitFor()
    await names(page, 'in the column mapper')
    await press('Escape')
    await reach('button', 'What the printer gets')
    await press('Enter')
    await find('textbox', 'What the printer gets').waitFor()
    await names(page, 'with everything open')
  }),
  'the check for names finds a control without one': () => using('labels', {}, async ({ page }) => {
    await page.evaluate(() => document.querySelector('main').append(document.createElement('button')))
    const { bad } = await withoutName(page)
    check(bad.length === 1 && bad[0].startsWith('button'), `It found: ${bad.join(', ') || 'nothing'}`)
  }),

  'without its extension the panel opens with all values, and only lists say so': () => {
    const values = {
      Target: fixed('warehouse'), Table: fixed('dbo.Orders'), Mode: fixed('Merge'), Key: fixed(['OrderNo']), KeepIdentity: { mode: 'variable', text: 'howToNumber' }, Map: fixed({ OrderNo: 'order_no' }), BatchSize: { mode: 'code', text: 'isNight ? 50000 : 5000' }, TableLock: fixed(true)
    }
    const described = { Map: { for: '["warehouse","dbo.Orders"]', items: [{ name: 'OrderNo', type: 'nvarchar(20)' }, { name: 'Amount', type: 'decimal(12,2)' }, { name: 'Note', type: 'nvarchar(40)', whenEmpty: 'NULL' }] } }
    return using('write', {
      connections: { warehouse: 'nothing' },
      prepare: () => { rmSync(join(folder, 'extensions'), { recursive: true }); writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.write, values, described })) }
    }, async ({ page, hands: { find, reach, press }, starts }) => {
      same(await find('combobox', 'Connection').inputValue(), 'warehouse')
      same(await find('combobox', 'Table').inputValue(), 'dbo.Orders')
      check(await find('radio', 'Merge').isChecked(), 'Merge is not chosen.')
      check(await find('button', 'Remove OrderNo from Key columns').isVisible(), 'The key is not there.')
      same(await find('combobox', 'Keep identity').inputValue(), 'howToNumber')
      check(await find('gridcell', /^OrderNo: filled by order_no, by hand/).isVisible() && await find('gridcell', /^Amount: filled by amount, by name/).isVisible() && await find('gridcell', /^Note: empty, gets NULL/).isVisible(), 'The columns are not there.')
      check((await page.locator('.code-box').innerText()).replaceAll('\u00a0', ' ').includes('isNight ? 50000 : 5000'), 'The C# is not there.')
      check(await find('switch', 'Table lock').isChecked(), 'The switch is not on.')
      const message = page.getByText('The extension is not installed here', { exact: false })
      same(await message.count(), 0)
      const errors = await find('radio', /^Errors/).innerText()
      await reach('button', 'Refresh the columns of Column mappings')
      await press('Enter')
      await page.getByText('These are the columns as they were last read.', { exact: false }).waitFor()
      // An extension that is not here is no error of a setting.
      same(await find('radio', errors).count(), 1)
      await reach('button', 'Exact SQL')
      await press('Enter')
      await until('the view to say so', async () => await message.count() === 2)
      await press('Enter')
      await reach('combobox', 'Table')
      await press('ArrowDown')
      const list = page.locator('.combo-popup').getByText('The extension is not installed here', { exact: false })
      await list.waitFor()
      check((await list.innerText()).includes('You can type the value.'), 'The list does not say what to do.')
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('dbo.Other')
      await savedAs({ ...values, Table: fixed('dbo.Other') })
      same(await starts(), 0)
    })
  },

  'without their extensions the loop and the text file open with all values too': async () => {
    const without = values => ({ prepare: () => { rmSync(join(folder, 'extensions'), { recursive: true }); writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: values.step, values: values.values, described: {} })) } })
    await using('loop', without({ step: steps.loop, values: filledLoop }), async ({ page, hands: { find } }) => {
      same(await find('combobox', 'Loop over').inputValue(), 'files')
      same(await find('textbox', 'Failures allowed').inputValue(), '5')
      await until('the C# of the key', async () => (await page.locator('.code-box').innerText()).includes('file.Path'))
      check(await find('radio', 'All of it again').isChecked(), 'The choice is not there.')
      same(await find('radio', 'Errors (0)').count(), 1)
      await savedAs(filledLoop)
    })
    await using('file', without({ step: steps.file, values: filledFile('orders.csv') }), async ({ page, hands: { find, reach, press }, starts }) => {
      same(await find('combobox', 'File').inputValue(), 'orders.csv')
      same(await find('gridcell', 'Looks like of OrderDate: dd.MM.yyyy').count(), 1)
      same(await find('radio', 'Errors (0)').count(), 1)
      const message = page.getByText('The extension is not installed here', { exact: false })
      same(await message.count(), 0)
      await reach('button', 'Read the names from the file')
      await press('Enter')
      await until('the button to say so', async () => await message.count() === 1)
      await reach('button', 'Read First lines again')
      await press('Enter')
      await until('the sample to say so', async () => await message.count() === 2)
      await savedAs(filledFile('orders.csv'))
      same(await starts(), 0)
    })
  },

  'opening the panel of a text file runs no code': () => using('file', {
    prepare: () => writeFileSync(join(folder, 'step.json'), JSON.stringify({ step: steps.file, values: filledFile('orders.csv'), described: {} }))
  }, async ({ page, hands: { press, reach }, starts }) => {
    for (let stop = 0; stop < 40; stop++) await press('Tab')
    await page.locator('.sample').getByText('Not read yet').waitFor()
    same(await starts(), 0)
    await reach('button', 'Read First lines again')
    await press('Enter')
    await sampleOf(page, '5 rows, 0 errors')
    same(await starts(), 1)
  }),

  'an answer of the wrong shape is an error at its place, and nothing stays at Loading': () => using('careless', {}, async ({ page, hands: { reach, press, type }, starts }) => {
    const wrong = 'The extension answered with something else than what belongs here.', popup = page.locator('.combo-popup')
    for (const [label, message] of [['No answer', wrong], ['Holes in the answer', wrong], ['Something between the answers', 'The extension sent something that is not an answer and was stopped.']]) {
      await reach('combobox', label)
      await press('ArrowDown')
      await popup.getByText(message, { exact: false }).waitFor()
      same(await popup.getByText('Loading').count(), 0)
      await press('Escape')
    }
    await reach('button', 'Write the text')
    await press('Enter')
    await page.locator('.panel-button').getByText(wrong).waitFor()
    await savedAs({})
    await reach('textbox', 'Text', 'Shift+Tab')
    await type('a')
    await press('Tab')
    await page.locator('.mapper').getByText(wrong).waitFor()
    await page.locator('.sample').getByText(wrong).waitFor()
    await reach('button', 'Code')
    await press('Enter')
    await page.locator('.text-view').getByText(wrong).waitFor()
    // Only the noise ended a process.
    same(await starts(), 2)
  }),

  'a step that is open in a window is left alone by a second one': async () => {
    await using('labels', {}, async () => {
      for (const again of [makeProject, refresh]) {
        let refused
        try { again(folder, {}) } catch (error) { refused = error }
        check(refused instanceof OpenElsewhere && refused.message.startsWith('This step is open in another window. Close that one first.'), `It said: ${refused?.message}`)
      }
      check(existsSync(join(folder, 'context.json')), 'The project was emptied.')
    })
    check(!existsSync(join(folder, 'open.pid')), 'The closed window still counts as open.')
    // The number of a process that is long gone.
    writeFileSync(join(folder, 'open.pid'), '4194303')
    makeProject(folder, {})
  },

  'opening a panel runs no code of its extension, and opening a list does': () => using('watched', {}, async ({ page, hands: { reach, press, type, find }, starts }) => {
    const mark = join(folder, 'extensions/Tripwire/Tripwire.dll.ran')
    // Everything is looked at once, and the filters are used too.
    for (let stop = 0; stop < 25; stop++) await press('Tab')
    await reach('radio', 'All')
    await press('ArrowRight', 'ArrowRight', 'Home')
    await reach('button', 'Name: Fixed')
    await press('Enter', 'Escape')
    // A change that was taken back is no change.
    await reach('textbox', 'Folder')
    await type('x')
    await press('ControlOrMeta+z', 'Tab')
    await savedAs({})
    same([await starts(), existsSync(mark)], [0, false])
    await reach('combobox', 'Name')
    await press('ArrowDown')
    await find('option', 'one').waitFor()
    same([await starts(), existsSync(mark)], [1, true])
    same(await find('gridcell', /^Id: /).count(), 0)
    await page.keyboard.press('Escape')
  }),

  'an extension that hangs is stopped, and the panel stays usable': () => using('watched', { more: { seconds: 5 } }, async ({ page, hands: { reach, press, type, find }, starts }) => {
    await reach('combobox', 'Slow list')
    await press('ArrowDown')
    await until('the process', async () => await starts() === 1)
    await type('by hand')
    await page.getByRole('main').getByRole('alert').waitFor()
    check((await page.getByRole('main').getByRole('alert').innerText()).includes('did not answer within 5 seconds and was stopped'), 'It does not say what happened.')
    await press('Escape')
    await savedAs({ Slow: fixed('by hand') })
    await reach('combobox', 'Name')
    await press('ArrowDown')
    await find('option', 'two').waitFor()
    await press('ArrowDown', 'ArrowDown', 'Enter')
    await savedAs({ Slow: fixed('by hand'), Name: fixed('two') })
    // One for the list as it opened, one for the search that was asked again, and one for the other list.
    same(await starts(), 3)
  }),

  'a list that was closed and hangs takes no other list with it': async () => {
    makeProject(folder, {})
    const extension = new ExtensionProcess({ host: JSON.parse(launch(folder, 'watched').env.VARIA_PANEL_START).host, file: join(folder, 'extensions/Tripwire/Tripwire.dll'), seconds: 5 })
    let id = 0
    const ask = method => extension.ask({ id: ++id, step: steps.watched, method, draft: { settings: {}, described: {}, incoming: [] }, search: { text: '' } })
    try {
      const closed = ask('Never')
      extension.cancel(id)
      // One question is always on its way when the time of the closed list is over.
      while (extension.starts < 2) { const answer = await ask('Names'); check(answer.ok, answer.message) }
      same((await closed).ok, false)
    } finally { extension.stop() }
  },

  'a server that does not answer shows an error at the list, and the panel stays usable': async () => {
    // It takes the call and then says nothing.
    const sockets = new Set(), silent = createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
    await new Promise(done => silent.listen(0, '127.0.0.1', done))
    const connections = { warehouse: connectionText({ server: `tcp:127.0.0.1,${silent.address().port}`, database: 'master', user: 'nobody', password: 'nothing' }) }
    try {
      await using('write', { connections }, async ({ page, hands: { reach, press, retype, type } }) => {
        // Nothing here has made an editor, which the icons once needed.
        check(await page.evaluate(() => getComputedStyle(document.querySelector('.codicon'), '::before').content) !== 'none', 'The icons are not drawn.')
        await reach('combobox', 'Connection')
        await type('warehouse')
        await reach('combobox', 'Table')
        await press('ArrowDown')
        await until('the call', () => sockets.size > 0)
        await page.getByText('Loading', { exact: true }).waitFor()
        await reach('textbox', 'Batch size')
        await retype('750')
        await savedAs({ Target: fixed('warehouse'), BatchSize: fixed('750') })
        await reach('combobox', 'Table', 'Shift+Tab')
        await press('ArrowDown')
        await page.locator('.combo-popup').getByRole('alert').waitFor({ timeout: 30_000 })
        await type('dbo.Orders')
        await savedAs({ Target: fixed('warehouse'), BatchSize: fixed('750'), Table: fixed('dbo.Orders') })
      })
    } finally { for (const socket of sockets) socket.destroy(); silent.close() }
  }
})
