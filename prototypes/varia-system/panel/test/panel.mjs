// The panel on every system, without a database: a made-up step, a loop, a text file, an extension that is not there, one
// that leaves a mark when its code runs, one that hangs, one that answers nonsense, and a server that does not answer.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { ExtensionProcess } from '../app/extension-process.mjs'
import { connectionText, launch, makeProject, OpenElsewhere, refresh, savedStep, steps, work } from '../project.mjs'
import { check, runCases, same, until } from './cases.mjs'
import { openPanel, withoutName } from './keyboard.mjs'

const folder = join(work, 'test'), fixed = value => ({ mode: 'fixed', value })
let opened
async function using(step, { connections = {}, more, prepare } = {}, run) {
  makeProject(folder, connections)
  prepare?.()
  const panel = opened = await openPanel(folder, step, connections, more)
  try { await run(panel) } finally { await panel.close() }
  same(panel.problems, [])
}
const saved = () => existsSync(join(folder, 'step.json')) ? savedStep(folder).values : undefined
/** Applies what is in the panel, and looks at the step. A step that was never applied has no file. */
const savedAs = async wanted => { await opened.hands.apply(); same(saved() ?? {}, wanted) }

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

/** From here the extension answers only when the test calls `answer`. */
const holdAnswers = app => app.evaluate(() => {
  const { extension } = globalThis, ask = extension.ask.bind(extension)
  globalThis.questions = 0
  extension.ask = async question => { globalThis.questions++; await new Promise(done => { globalThis.answer = done }); return ask(question) }
})
/** What stands beside OK, Cancel and Apply. */
const state = page => page.locator('#state').textContent()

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
    await holdAnswers(app)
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

  'nothing is written before Apply, and Cancel drops what came after it': () => using('labels', {}, async ({ page, endedBy, hands: { find, reach, press, retype } }) => {
    const apply = find('button', 'Apply'), off = () => apply.getAttribute('aria-disabled')
    same([await state(page), await off()], ['Nothing to apply.', 'true'])
    // An off button does nothing.
    await apply.click({ force: true })
    // What is shown follows the draft: the columns, and the exact text.
    await find('button', 'Refresh the columns of What is printed where').click()
    await find('gridcell', /^Name: filled by Name/).waitFor()
    await find('button', 'What the printer gets').click()
    await reach('textbox', 'Give up after', 'Shift+Tab')
    await retype('90 s')
    await viewSays(page, '"seconds": 90')
    await reach('textbox', 'Copies')
    await retype('3')
    same([saved(), await off()], [undefined, null])
    check((await state(page)).startsWith('Not applied yet.'), await state(page))
    await apply.click()
    await page.getByText(/^Applied/).first().waitFor()
    const values = { GiveUp: fixed('90 s'), Copies: fixed('3') }
    same([saved(), Object.keys(savedStep(folder).described), await off(), page.isClosed()], [values, ['Places'], 'true', false])
    await reach('textbox', 'Copies', 'Shift+Tab')
    await retype('4')
    await until('Apply to be on', async () => await off() === null)
    // It says itself that it closes, so it does not ask.
    await endedBy(find('button', 'Cancel').click())
    same(saved(), values)
  }),

  'OK applies and closes, with the keyboard only': () => using('labels', {}, async ({ page, endedBy, hands: { reach, press, retype } }) => {
    await reach('textbox', 'Copies')
    await retype('3')
    await reach('button', 'OK')
    // Both buttons say to a screen reader whether the values can be applied.
    same(await page.getByRole('button', { name: 'OK', exact: true, description: await state(page) }).count(), 1)
    await endedBy(press('Enter'))
    same(saved(), { Copies: fixed('3') })
  }),

  'undo and redo work in the draft, also back over an Apply': () => using('labels', {}, async ({ endedBy, hands: { find, reach, press, retype, apply } }) => {
    const off = () => find('button', 'Apply').getAttribute('aria-disabled'), isOff = wanted => until(`Apply to be ${wanted ? 'off' : 'on'}`, async () => (await off() === 'true') === wanted, 5)
    await reach('textbox', 'Copies')
    await retype('3')
    await isOff(false)
    await press('ControlOrMeta+z')
    await isOff(true)
    same(saved(), undefined)
    await press('ControlOrMeta+y')
    await apply()
    await press('ControlOrMeta+z')
    await isOff(false)
    same(saved(), { Copies: fixed('3') })
    await press('ControlOrMeta+y')
    await isOff(true)
    // The default written out is no change either.
    await retype('1')
    await isOff(false)
    await apply()
    await press('ControlOrMeta+z', 'ControlOrMeta+z')
    await isOff(true)
    await endedBy(find('button', 'Cancel').click())
    same(saved(), { Copies: fixed('1') })
  }),

  'closing the window asks first if something is not applied': async () => {
    const closeIt = app => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()).catch(() => {})
    await using('labels', {}, async ({ app, endedBy }) => { await endedBy(closeIt(app)) })
    same(saved(), undefined)
    for (const [answer, wanted] of [['Discard', undefined], ['Apply and close', { Places: fixed({ Street: 'Region' }) }]]) {
      await using('labels', {}, async ({ app, page, endedBy, hands: { find, reach, press, type } }) => {
        await reach('button', 'Refresh the columns of What is printed where')
        await press('Enter')
        await find('gridcell', /^Street: empty/).click()
        // Typed, and not taken yet. Whoever closes the window does not leave the cell first.
        await type('Region')
        const top = () => page.locator('.panel-rows').boundingBox(), before = await top(), keep = find('button', 'Keep editing')
        await closeIt(app)
        await focused('the question', keep)
        await page.getByRole('alertdialog', { name: 'There are changes that are not applied.' }).waitFor()
        same([await top(), saved()], [before, undefined])
        // Only its three buttons can be reached.
        same(await withoutName(page), { count: 3, bad: [] })
        // Closing again, and undo, change nothing.
        await closeIt(app)
        await press('ControlOrMeta+z', 'Enter')
        const cell = find('gridcell', /^Street: filled by Region/)
        await focused('the cell again', page.locator('[data-field="setting-Places"]').locator(':focus'))
        same([await cell.count(), await keep.count()], [1, 0])
        await closeIt(app)
        await endedBy(find('button', answer).click())
      })
      same(saved(), wanted)
    }
  },

  'Escape is Cancel, but first it closes what is open': () => using('labels', {}, async ({ page, endedBy, hands: { find, reach, press, type } }) => {
    const popup = page.locator('.combo-popup'), keep = find('button', 'Keep editing')
    await reach('combobox', 'Printer')
    await type('Printer 007')
    await find('option', /^Printer 007/).waitFor()
    await press('Escape')
    same([await popup.count(), await keep.count(), page.isClosed()], [0, 0, false])
    await reach('button', 'Paper: Fixed')
    await press('Enter')
    await find('menuitemradio', /^Variable/).waitFor()
    await press('Escape')
    same([await page.getByRole('menu').count(), await keep.count()], [0, 0])
    // A list of the browser. On a Mac it is a menu of the system, which keeps the key to itself.
    if (process.platform !== 'darwin') {
      const paper = await reach('combobox', 'Paper', 'Shift+Tab'), isOpen = () => paper.evaluate(list => list.matches(':open'))
      await press('Alt+ArrowDown')
      await until('the list of the browser', isOpen)
      await press('Escape')
      await until('the list to close', async () => !await isOpen())
      same(await keep.count(), 0)
    }
    await reach('button', 'Refresh the columns of What is printed where')
    await press('Enter')
    await find('gridcell', /^Street: empty/).click()
    await popup.waitFor()
    await press('Escape')
    await focused('the cell', find('gridcell', /^Street: empty/))
    // Nothing is open any more, so it asks. Escape there goes back to the same place.
    await press('Escape')
    await focused('the question', keep)
    await press('Escape')
    await focused('the cell', find('gridcell', /^Street: empty/))
    same([await keep.count(), saved()], [0, undefined])
    await press('Escape')
    await endedBy(find('button', 'Discard').click())
    same(saved(), undefined)
  }),

  'Escape closes at once when nothing has changed': () => using('labels', {}, async ({ endedBy, hands: { reach, press, type } }) => {
    await reach('textbox', 'Greeting')
    // To the end of the text. On a Mac the End key does not do that, and typing would replace the whole text.
    await press('ArrowRight')
    await type('x')
    await endedBy(press('Backspace', 'Escape'))
    same(saved(), undefined)
  }),

  'a value that is not valid is shown, and can be applied': () => using('write', withTable({ Map: fixed({ OrderNo: 'order_no' }) }), async ({ page, endedBy, hands: { find, reach, retype } }) => {
    await reach('textbox', 'Batch size')
    await retype('many')
    await page.locator('.panel-rows').getByText('Write a whole number.').waitFor()
    same(await state(page), 'Not applied yet. It can be applied, also with 1 error.')
    await find('button', 'Apply').click()
    await until('the word that it is applied', async () => await state(page) === 'Applied, with 1 error.')
    same(saved().BatchSize, fixed('many'))
    await endedBy(find('button', 'OK').click())
  }),

  'OK waits for the columns that are on their way': () => using('labels', {}, async ({ app, page, endedBy, hands: { find } }) => {
    await holdAnswers(app)
    await find('button', 'Refresh the columns of What is printed where').click()
    await find('button', 'OK').click()
    await until('the word that it waits', async () => await state(page) === 'Waiting for the extension. Then it is applied.')
    // Nothing can be changed under it, and Cancel or Escape only take it back.
    same(await page.locator('.panel-rows').evaluate(rows => rows.inert), true)
    for (const takeBack of [() => find('button', 'Cancel').click(), () => page.keyboard.press('Escape')]) {
      await takeBack()
      await until('the end of the wait', async () => await state(page) === 'Nothing to apply.')
      same([page.isClosed(), await page.locator('.panel-rows').evaluate(rows => rows.inert)], [false, false])
      await find('button', 'OK').click()
    }
    await endedBy(app.evaluate(() => globalThis.answer()))
    same(savedStep(folder).described.Places.items.map(item => item.name), ['Name', 'Street', 'Remark', 'Printed at'])
  }),

  'OK does not wait for an answer about an earlier table, and its error calls nothing off': async () => {
    for (const late of [true, false]) {
      await using('write', { connections: { warehouse: 'nothing' } }, async ({ app, page, endedBy, hands: { find, reach, type, retype } }) => {
        // Questions for columns stay open until the test answers them. There can be one more, about a name that is only half typed.
        await app.evaluate(() => {
          const { extension } = globalThis, ask = extension.ask.bind(extension)
          globalThis.open = {}
          extension.ask = question => question.method === 'FindColumns' ? new Promise(done => { globalThis.open[question.draft.settings.Table.value] = done }) : ask(question)
        })
        const asked = table => until(`the question about ${table}`, () => app.evaluate((_, table) => table in globalThis.open, table)), waits = 'Waiting for the extension. Then it is applied.'
        await reach('combobox', 'Connection')
        await type('warehouse')
        await reach('combobox', 'Table')
        await type('dbo.Old')
        await reach('button', 'Table: Fixed')
        await asked('dbo.Old')
        await reach('combobox', 'Table', 'Shift+Tab')
        await retype('dbo.Orders')
        await find('button', 'OK').click()
        await asked('dbo.Orders')
        await until('the word that it waits', async () => await state(page) === waits)
        if (late) {
          await app.evaluate(() => globalThis.open['dbo.Old']({ ok: false, why: 'failed', message: 'There is no such table.' }))
          // Another question to the page, so what the answer does is drawn.
          await page.evaluate(() => new Promise(done => setTimeout(done, 100)))
          same([await state(page), page.isClosed()], [waits, false])
        }
        await endedBy(app.evaluate((_, items) => globalThis.open['dbo.Orders']({ ok: true, result: { items } }), orders))
      })
      same([saved().Table, savedStep(folder).described.Map.items.length], [fixed('dbo.Orders'), orders.length])
    }
  },

  'an error that comes while OK waits is not hidden by closing': () => using('write', { connections: { warehouse: 'Server=nothing' } }, async ({ page, endedBy, hands: { find, reach, type } }) => {
    await reach('combobox', 'Connection')
    await type('warehouse')
    await reach('combobox', 'Table')
    await type('master.dbo.Nope')
    // Leaving the field asks for the columns, and the extension refuses this name.
    await find('button', 'OK').click()
    await page.locator('.dialog-footer').getByRole('alert').getByText('The extension reported an error, so nothing is applied yet. Press again to apply it like this.').waitFor()
    same(saved(), undefined)
    await focused('OK', find('button', 'OK'))
    await endedBy(page.keyboard.press('Enter'))
    same(saved(), { Target: fixed('warehouse'), Table: fixed('master.dbo.Nope') })
  }),

  'a step that cannot be written says so and stays open': () => using('labels', { prepare: () => mkdirSync(join(folder, 'step.json.new')) }, async ({ app, page, problems, hands: { find, reach, retype } }) => {
    await reach('textbox', 'Copies')
    await retype('3')
    for (const name of ['OK', 'Apply']) {
      await find('button', name).click()
      await page.locator('.dialog-footer').getByRole('alert').getByText(/^The step could not be written \(E\w+\)\. Nothing was applied\.$/).waitFor()
      same([page.isClosed(), await find('button', 'Apply').getAttribute('aria-disabled'), existsSync(join(folder, 'step.json'))], [false, null, false])
    }
    rmSync(join(folder, 'step.json.new'), { recursive: true })
    await savedAs({ Copies: fixed('3') })
  }),

  'what is pressed while the step is written loses nothing': async () => {
    const closeIt = app => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    /** Presses OK or Apply, and the step is not written before the test calls `write`. With `false` it cannot be written. */
    const whileWriting = (name, run) => using('labels', {}, async panel => {
      const { app, page, hands: { find, reach, retype } } = panel
      await app.evaluate(({ ipcMain }) => {
        const save = ipcMain._invokeHandlers.get('save')
        globalThis.writes = 0
        ipcMain.removeHandler('save')
        ipcMain.handle('save', async (...given) => { globalThis.writes++; return await new Promise(done => { globalThis.write = done }) ? save(...given) : { ok: false, message: 'Refused.' } })
      })
      await reach('textbox', 'Copies')
      await retype('3')
      await find('button', name).click()
      const writes = wanted => until(`write ${wanted}`, () => app.evaluate((_, wanted) => globalThis.writes === wanted, wanted))
      await writes(1)
      await until('the word that it is written', async () => await state(page) === 'Writing the step.')
      await run({ ...panel, writes, write: can => app.evaluate((_, can) => { globalThis.write(can) }, can), held: () => page.locator('.panel-rows').evaluate(rows => rows.inert), failed: page.locator('.dialog-footer').getByRole('alert').getByText('Refused.') })
    })
    // OK cannot be called off any more. Nothing can be typed that would be lost when it closes.
    await whileWriting('OK', async ({ app, page, endedBy, write, held, hands: { find, press } }) => {
      const cancel = find('button', 'Cancel')
      same([await cancel.getAttribute('aria-disabled'), await held()], ['true', true])
      await cancel.click({ force: true })
      await find('button', 'Apply').click({ force: true })
      await press('Escape')
      await closeIt(app)
      // Another question to the page, so what the keys do is drawn.
      await page.evaluate(() => new Promise(done => setTimeout(done, 100)))
      same([await held(), await find('button', 'Keep editing').count(), await state(page)], [true, 0, 'Writing the step.'])
      await endedBy(write(true))
    })
    same(saved(), { Copies: fixed('3') })
    // If it fails, everything can be used again.
    await whileWriting('OK', async ({ page, endedBy, write, held, failed, hands: { find } }) => {
      await write(false)
      await failed.waitFor()
      same([page.isClosed(), await held(), await find('button', 'Cancel').getAttribute('aria-disabled')], [false, false, null])
      await endedBy(find('button', 'Cancel').click())
    })
    same(saved(), undefined)
    // Apply leaves the panel free. What is typed meanwhile is not applied by it, and OK writes it afterwards.
    await whileWriting('Apply', async ({ page, endedBy, writes, write, held, hands: { find, reach, retype } }) => {
      same(await held(), false)
      await reach('textbox', 'Copies', 'Shift+Tab')
      await retype('4')
      // Leaving the field settles the value.
      await reach('textbox', 'Greeting')
      await write(true)
      await until('the word that something is left', async () => (await state(page)).startsWith('Not applied yet.'))
      same([saved(), await page.evaluate(() => new Promise(done => setTimeout(done, 100, 'waited')))], [{ Copies: fixed('3') }, 'waited'])
      await writes(1)
      await find('button', 'Apply').click()
      await writes(2)
      await reach('textbox', 'Copies', 'Shift+Tab')
      await retype('5')
      await find('button', 'OK').click()
      await until('the panel to be held', held)
      same(await page.evaluate(() => new Promise(done => setTimeout(done, 100, 'waited'))), 'waited')
      // One after the other, and OK closes only after its own.
      await writes(2)
      await write(true)
      await writes(3)
      same(saved(), { Copies: fixed('4') })
      await endedBy(write(true))
    })
    same(saved(), { Copies: fixed('5') })
    // Cancel and the cross wait for it. Cancel then drops the rest, and the cross asks about it.
    await whileWriting('Apply', async ({ endedBy, write, held, hands: { find, reach, retype } }) => {
      await reach('textbox', 'Copies', 'Shift+Tab')
      await retype('4')
      await find('button', 'Cancel').click()
      await until('the panel to be held', held)
      await endedBy(write(true))
    })
    same(saved(), { Copies: fixed('3') })
    await whileWriting('Apply', async ({ app, endedBy, write, held, hands: { find, reach, retype } }) => {
      // The value from before the first Apply again. Without waiting this would look as if nothing had changed.
      await reach('textbox', 'Copies', 'Shift+Tab')
      await retype('1')
      await closeIt(app)
      await until('the panel to be held', held)
      same(await find('button', 'Keep editing').count(), 0)
      await write(true)
      await focused('the question', find('button', 'Keep editing'))
      await endedBy(find('button', 'Discard').click())
    })
    same(saved(), { Copies: fixed('3') })
    // And neither closes if it could not be written.
    for (const leave of [({ hands: { find } }) => find('button', 'Cancel').click(), ({ app }) => closeIt(app)]) await whileWriting('Apply', async panel => {
      await leave(panel)
      await until('the panel to be held', panel.held)
      await panel.write(false)
      await panel.failed.waitFor()
      await until('the panel to be free', async () => !await panel.held())
      same([panel.page.isClosed(), await panel.hands.find('button', 'Keep editing').count()], [false, 0])
    })
  },

  'a name that was typed and not added is not lost by OK': async () => {
    await using('labels', {}, async ({ endedBy, hands: { find, reach, type } }) => {
      await reach('textbox', 'Name of a column for What is printed where')
      await type('Region')
      await endedBy(find('button', 'OK').click())
      same(saved(), { Places: fixed({ Region: 'Region' }) })
    })
    await using('file', {}, async ({ endedBy, hands: { find, reach, type } }) => {
      await reach('textbox', 'Name of a new column in Columns')
      await type('One')
      await endedBy(find('button', 'OK').click())
      same(saved(), { Columns: fixed([{ name: 'One', type: 'text' }]) })
    })
  },

  'without its extension a step keeps every byte until something is applied, and then every other value': async () => {
    // Written by a newer version, with a setting that nobody here knows, and laid out in another way.
    const values = { Later: { mode: 'fixed', value: { deep: [1, null, 'Øya'] } }, Table: fixed('dbo.Orders'), Target: fixed('warehouse'), BatchSize: fixed(' 5000'), Map: fixed({ Gone: 'x', OrderNo: 'order_no' }) }
    const text = `${JSON.stringify({ values, step: steps.write, described: { Map: { for: '["warehouse","dbo.Orders"]', items: orders } } }, null, 1)}\n\n`, without = { connections: { warehouse: 'nothing' }, prepare: () => { rmSync(join(folder, 'extensions'), { recursive: true }); writeFileSync(join(folder, 'step.json'), text) } }
    await using('write', without, async ({ page, endedBy, hands: { find } }) => {
      same(await state(page), 'Nothing to apply.')
      await endedBy(find('button', 'OK').click())
      same(readFileSync(join(folder, 'step.json'), 'utf8'), text)
    })
    await using('write', without, async ({ endedBy, starts, hands: { find } }) => {
      await find('switch', 'Table lock').click()
      same(await starts(), 0)
      await endedBy(find('button', 'OK').click())
      same(JSON.stringify(saved()), JSON.stringify({ ...values, TableLock: fixed(true) }))
    })
  },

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
    await opened.hands.apply()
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
      // Closes the list. Without one it would be Cancel.
      if (role === 'combobox') await press('Escape')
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

  'a late report of the browser about the caret does not move it back': () => using('labels', {}, async ({ page, hands: { reach, press, type } }) => {
    await reach('textbox', 'Template')
    await type('(abc) good')
    const drawn = place => until(`the caret drawn at ${place}`, () => page.evaluate(place => getSelection().anchorNode?.data.length >= 10 && getSelection().anchorOffset === place, place))
    // The page draws nothing until `letGo`, also nothing that waited for the next frame already. The clock is put forward
    // because the editor looks away for 100 ms after it drew.
    const hold = () => page.evaluate(async () => {
      const { requestAnimationFrame: frame } = window, { now } = Date, held = []
      window.requestAnimationFrame = call => held.push(call)
      window.letGo = () => { window.requestAnimationFrame = frame; Date.now = now; held.forEach(call => frame(call)) }
      await new Promise(done => frame(done))
      Date.now = () => now() + 1000
    })
    const letGo = () => page.evaluate(() => window.letGo())
    await drawn(10)
    // What a busy computer does by itself at times: keys come before the next frame, and the report of the browser about the
    // last one comes behind them.
    await hold()
    await press(...Array(6).fill('ArrowLeft'))
    same(await page.evaluate(() => getSelection().anchorOffset), 10)
    await page.evaluate(() => { document.dispatchEvent(new Event('selectionchange')) })
    await type('d')
    await letGo()
    await savedAs({ Template: fixed('(abcd) good') })

    // A screen reader or a braille display moves the caret in the same way, and is still heard.
    await press('End')
    await drawn(11)
    await hold()
    await page.evaluate(() => {
      // An older report may come just before. The editor drops what follows it within 5 ms, with or without the panel, so the
      // clock is put forward once more.
      document.dispatchEvent(new Event('selectionchange'))
      const { now } = Date
      Date.now = () => now() + 1000
      getSelection().collapse(getSelection().anchorNode, 5)
    })
    await until('the caret where it was put', () => page.evaluate(() => document.activeElement.editContext.selectionStart === 5))
    await letGo()
    await type('e')
    await savedAs({ Template: fixed('(abcde) good') })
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
