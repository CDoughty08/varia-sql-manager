// The guide through the three tasks, with made-up programs instead of windows and a database.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { remove, work } from '../project.mjs'
import { chosen, lead, newFile, questions, Stopped } from '../tasks/guide.mjs'
import { panelMissing, panelValues, studioMissing, studioValues } from '../tasks/tasks.mjs'
import { check, runCases, same } from './cases.mjs'

const folder = join(work, 'test-guide')
/** Goes through the guide. `answers` has what the person writes, by a part of the question. A list is for one question that
 * comes more than once. Everything else gets just Enter. Each question takes `seconds`, or the next of them. */
async function through({ answers = {}, seconds = 5, more, openPanel = () => ({ missing: () => [], close() {} }), studioMissing = () => [] } = {}) {
  remove(folder)
  const asked = [], said = [], file = newFile(folder)
  let clock = 0
  const ask = async text => {
    asked.push(text)
    if (text.includes('when you are done')) clock += 1000 * (Array.isArray(seconds) ? seconds.shift() ?? 5 : seconds)
    const given = Object.entries(answers).find(([part]) => text.includes(part))?.[1], answer = (Array.isArray(given) ? given.shift() : given) ?? ''
    if (answer instanceof Error) throw answer
    return answer
  }
  let error
  try { await lead({ ask, say: text => said.push(text), file, openPanel, studioMissing, clock: () => clock, ...more }) } catch (thrown) { error = thrown }
  return { asked, said, error, text: existsSync(file) ? readFileSync(file, 'utf8') : undefined }
}
const rows = text => text.split('\n').filter(line => /^\| \d/.test(line)).map(line => line.split(/(?<!\\)\|/).slice(2, -1).map(cell => cell.trim()))

await runCases({
  'each task gets its own times, remarks and verdict': async () => {
    const { text, error, asked } = await through({ answers: { 'Task 1: is': 'yes', 'Task 2: is': 'no, a | b', 'change the step to a merge': 'fine', 'Or write leave': 'leave' }, studioMissing: index => index === 1 ? ['Keep identity is not on.', 'One | two.'] : [] })
    same(error, undefined)
    same(rows(text), [
      ['5 s', '5 s', 'none', 'none', 'yes'],
      ['5 s', '5 s (left before it was as asked: Keep identity is not on. One \\| two.)', 'none', 'none', 'no, a \\| b'],
      ['5 s', '5 s', 'none', 'none', 'not given']
    ])
    check(text.includes('Merge and its SQL: fine'), text)
    // The fault is told before the first task, and again at each one in SSIS Studio.
    check(asked[0].includes('known fault') && asked.filter(text => text.includes('the first thing you change')).length === 3, 'The fault of SSIS Studio is not told.')
  },

  'what is done is kept when a window does not open': async () => {
    let opened = 0
    const { text, error } = await through({ answers: { 'Write what you noticed': 'seen' }, openPanel() { if (++opened === 3) throw new Error('EPERM'); return { missing: () => [], close() {} } } })
    same(error.message, 'EPERM')
    const known = '5 s', none = 'not done'
    same(rows(text), [[known, known, 'seen', 'seen', 'not given'], [known, known, 'seen', 'seen', 'not given'], [none, none, none, none, none]])
    check(text.includes('Merge and its SQL: not done'), text)
  },

  'a time is kept before anything else is asked': async () => {
    const { text, error } = await through({ answers: { 'Write what you noticed': new Stopped() } })
    check(error instanceof Stopped, `It ended with ${error}`)
    same(rows(text)[0].slice(0, 2), ['5 s', 'not done'])
    const saving = await through({ answers: { 'press Ctrl+S': new Stopped() } })
    same(rows(saving.text)[0].slice(0, 2), ['5 s', '5 s (how it ended was not looked at)'])
  },

  'what is missing is said at once, in both programs, and the task goes on or is left': async () => {
    const inStudio = [['OrderNo is not filled by order_no.'], []], inPanel = [['Table lock is not on.'], ['Table lock is not on.']]
    const { text, said, asked, error } = await through({
      more: { only: [1], merge: false }, seconds: [10, 20, 30, 40], answers: { 'Or write leave': ['', '', 'leave'] },
      openPanel: () => ({ missing: () => inPanel.shift(), close() {} }), studioMissing: () => inStudio.shift()
    })
    same(error, undefined)
    // In this task SSIS Studio comes first. It went on after 10 s and was right after 20 more. The panel was left.
    same(rows(text)[1].slice(0, 2), ['70 s (left before it was as asked: Table lock is not on.)', '30 s'])
    same(said.filter(line => /as asked/.test(line)).map(line => line.trim()), ['The task is not yet as asked:\n    - OrderNo is not filled by order_no.', 'The task ended as asked.', 'The task is not yet as asked:\n    - Table lock is not on.', 'The task is not yet as asked:\n    - Table lock is not on.'])
    // Ctrl+S is asked for each time before the package is looked at.
    same(asked.filter(line => line.includes('press Ctrl+S')).length, 2)
  },

  'a start and an end at once are no time until somebody says so': async () => {
    const { text, asked } = await through({ more: { only: [0], merge: false }, seconds: [1, 6, 1], answers: { 'That was only 1.0 s': ['', 'yes'] } })
    same(asked.filter(line => line.includes('That was only')).length, 2)
    same(rows(text)[0].slice(0, 2), ['7 s', '1 s (so short that it was asked about)'])
  },

  'only some of the tasks can be done': async () => {
    same(chosen([]), { only: [0, 1, 2], merge: true })
    same(chosen(['3', '2']), { only: [1, 2], merge: false })
    same(chosen(['merge']), { only: [], merge: true })
    for (const word of ['4', 'two', '']) { let refused; try { chosen([word]) } catch (error) { refused = error.message } same(refused, `There is no task ${word}.`) }
    const { text, asked } = await through({ more: chosen(['3']) })
    same(rows(text).map(row => row[0]), ['not done', 'not done', '5 s'])
    check(text.includes('Merge and its SQL: not done') && !asked.some(line => line.includes('Task 1:')), text)
    check(!(await through({ more: chosen(['merge']) })).asked.some(line => line.includes('SSIS Studio opens')), 'It waits for a program that is not opened.')
  },

  'the end of a task is judged by what results, and not by how it was done': () => {
    const described = { Map: {} }, fixed = value => ({ mode: 'fixed', value }), found = (index, more) => panelMissing(index, { values: { ...panelValues[index + 1], ...more }, described })
    for (const index of [0, 1, 2]) { same(found(index), []); same(studioMissing(index, studioValues[index + 1]), []) }
    // A column that was also picked by hand under its own name, and a button that was pressed although it was chosen.
    same(found(1, { Map: fixed({ orderno: 'order_no', OrderId: 'OrderId' }), Mode: fixed('Add') }), [])
    // As the owner left task 2 on 2026-12-28.
    same(found(1, { Map: undefined, TableLock: fixed(true), BatchSize: fixed('0') }), ['OrderNo is not filled by order_no.'])
    same(panelMissing(2, { values: {}, described: {} }), ['The connection is not warehouse.', 'The table is not dbo.Orders.', 'The columns of the table have not been read.', 'OrderNo is not filled by order_no.', 'Keep identity is not on.', 'Table lock is not on.', 'The batch size is not 20000.'])
    same(studioMissing(1, studioValues[1]), ['order_no does not go to OrderNo. It goes to order_no.', 'Keep identity is not on.'])
    same(studioMissing(0, { ...studioValues[1], to: {} }).at(-1), 'Region does not go to Region. It goes nowhere.')
    same(studioMissing(2, studioValues[2]), ['Table lock is not on.', 'The rows per batch are not 20000.'])
  },

  'an earlier result is never replaced': () => {
    remove(folder)
    mkdirSync(folder, { recursive: true })
    for (const name of ['tasks-result.md', 'tasks-result-2.md', 'tasks-result-3.md']) {
      same(newFile(folder), join(folder, name))
      writeFileSync(join(folder, name), 'kept')
    }
  },

  'Ctrl+C ends the question that waits, and every one after it': async () => {
    const input = new PassThrough(), output = new PassThrough(), { ask, goOn, close } = questions(input, output)
    try {
      // What was typed before the question is no answer to it.
      input.write('early\n\n')
      const one = ask('One?')
      output.on('data', () => input.write(' first \n'))
      same(await one, 'first')
      output.removeAllListeners('data')
      goOn()
      const refused = ask('Two?').then(() => 'an answer', error => error)
      // This is what Node does with Ctrl+C in a terminal. A test cannot press it on Windows.
      process.emit('SIGINT')
      check(await Promise.race([refused, new Promise(done => setTimeout(done, 5000, 'nothing'))]) instanceof Stopped, 'The question went on.')
      for (const after of [() => ask('Three?'), async () => goOn()]) check(await after().catch(error => error) instanceof Stopped, 'It went on afterwards.')
      check(process.listenerCount('SIGINT') === 1, 'A second Ctrl+C would end the program before the database is dropped.')
    } finally { close() }
  },

  'a folder that a program still holds is removed when it lets go': async () => {
    const held = join(folder, 'held')
    mkdirSync(held, { recursive: true })
    // Windows does not remove the folder in which a program runs. Other systems do.
    const child = spawn(process.execPath, ['-e', "console.log('here'); setTimeout(() => {}, 1500)"], { cwd: held, stdio: ['ignore', 'pipe', 'inherit'] })
    await once(child.stdout, 'data')
    remove(held)
    check(!existsSync(held), 'The folder is still there.')
  }
})
