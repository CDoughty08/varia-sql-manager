// The panel on every system, without a database: a made-up step, an extension that is not there, one that leaves a mark
// when its code runs, one that hangs, and a server that does not answer.
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { ExtensionProcess } from '../app/extension-process.mjs'
import { connectionText, launch, makeProject, savedStep, steps, work } from '../project.mjs'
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
const names = async (page, where) => { const { count, bad } = await withoutName(page); check(count > 5, `Only ${count} controls were found ${where}.`); same([where, ...bad], [where]) }

await runCases({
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
    await retype('0')
    await reach('button', 'Exact SQL')
    await press('Enter')
    await page.locator('.text-view .view-lines').getByText('Batch size: 0 is not valid').first().waitFor()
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
      Target: fixed('warehouse'), Table: fixed('dbo.Orders'), Mode: fixed('Merge'), Key: fixed(['OrderNo']), Identity: { mode: 'variable', text: 'howToNumber' }, Map: fixed({ OrderNo: 'order_no' }), BatchSize: { mode: 'code', text: 'isNight ? 50000 : 5000' }, LockTable: fixed(true)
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
      same(await find('combobox', 'Identity column').inputValue(), 'howToNumber')
      check(await find('gridcell', /^OrderNo: filled by order_no, by hand/).isVisible() && await find('gridcell', /^Amount: filled by amount, by name/).isVisible() && await find('gridcell', /^Note: empty, gets NULL/).isVisible(), 'The columns are not there.')
      check((await page.locator('.code-box').innerText()).replaceAll('\u00a0', ' ').includes('isNight ? 50000 : 5000'), 'The C# is not there.')
      check(await find('switch', 'Lock the whole table').isChecked(), 'The switch is not on.')
      const message = page.getByText('The extension is not installed here', { exact: false })
      same(await message.count(), 0)
      const errors = await find('radio', /^Errors/).innerText()
      await reach('button', 'Refresh the columns of Column mapping')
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
