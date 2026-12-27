// The guide through the three tasks, with made-up programs instead of windows and a database.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { remove, work } from '../project.mjs'
import { lead, newFile, questions, Stopped } from '../tasks/guide.mjs'
import { check, runCases, same } from './cases.mjs'

const folder = join(work, 'test-guide')
/** Goes through the guide. `answers` has what the person writes, by a part of the question. Everything else gets just Enter. */
async function through({ answers = {}, openPanel = () => ({ endedAsAsked: () => true, close() {} }), studioEndedAsAsked = () => true } = {}) {
  remove(folder)
  const asked = [], said = [], file = newFile(folder)
  const ask = async text => {
    asked.push(text)
    const answer = Object.entries(answers).find(([part]) => text.includes(part))?.[1] ?? ''
    if (answer instanceof Error) throw answer
    return answer
  }
  let error
  try { await lead({ ask, say: text => said.push(text), file, openPanel, studioEndedAsAsked }) } catch (thrown) { error = thrown }
  return { asked, said, error, text: existsSync(file) ? readFileSync(file, 'utf8') : undefined }
}
const rows = text => text.split('\n').filter(line => /^\| \d/.test(line)).map(line => line.split(/(?<!\\)\|/).slice(2, -1).map(cell => cell.trim()))

await runCases({
  'each task gets its own times, remarks and verdict': async () => {
    const { text, error, asked } = await through({ answers: { 'Task 1: is': 'yes', 'Task 2: is': 'no, a | b', 'change the step to a merge': 'fine' }, studioEndedAsAsked: index => index !== 1 })
    same(error, undefined)
    same(rows(text), [
      ['0 s', '0 s', 'none', 'none', 'yes'],
      ['0 s', '0 s (not saved, or did not end as asked)', 'none', 'none', 'no, a \\| b'],
      ['0 s', '0 s', 'none', 'none', 'not given']
    ])
    check(text.includes('Merge and its SQL: fine'), text)
    // The fault is told before the first task, and again at each one in SSIS Studio.
    check(asked[0].includes('known fault') && asked.filter(text => text.includes('the first thing you change')).length === 3, 'The fault of SSIS Studio is not told.')
  },

  'what is done is kept when a window does not open': async () => {
    let opened = 0
    const { text, error } = await through({ answers: { 'Write what you noticed': 'seen' }, openPanel() { if (++opened === 3) throw new Error('EPERM'); return { endedAsAsked: () => true, close() {} } } })
    same(error.message, 'EPERM')
    const known = '0 s (how it ended was not looked at)', none = 'not done'
    same(rows(text), [['0 s', known, 'seen', 'seen', 'not given'], ['0 s', known, 'seen', 'seen', 'not given'], [none, none, none, none, none]])
    check(text.includes('Merge and its SQL: not done'), text)
  },

  'a time is kept before its remark is written': async () => {
    const { text, error } = await through({ answers: { 'Write what you noticed': new Stopped() } })
    check(error instanceof Stopped, `It ended with ${error}`)
    same(rows(text)[0].slice(0, 2), ['0 s (how it ended was not looked at)', 'not done'])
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
    const input = new PassThrough(), { ask, goOn, close } = questions(input, new PassThrough())
    try {
      input.write(' first \n')
      same(await ask('One?'), 'first')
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
