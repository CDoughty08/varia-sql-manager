// The conversation of try.mjs: what it asks, in which order, and what it writes down. The programs and the database come from
// outside, so the tests can go through all of it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { tasks } from './tasks.mjs'

export class Stopped extends Error { constructor() { super('Stopped.') } }

/** Asks one question after another. Ctrl+C, or the end of the input, ends the one that waits with `Stopped`. A line that
 * came before its question is no answer to it, such as a second Enter while a window opens. */
export function questions(input = process.stdin, output = process.stdout) {
  const reader = createInterface({ input }), { promise: stopped, reject } = Promise.withResolvers()
  let over = false, answer
  const stop = () => { over = true; reject(new Stopped()) }
  reader.on('line', line => { answer?.(line); answer = undefined }).on('close', stop)
  // Nobody may be waiting when it comes.
  stopped.catch(() => {})
  process.on('SIGINT', stop)
  return {
    /** For work between two questions. */
    goOn: () => { if (over) throw new Stopped() },
    async ask(text) {
      if (over) throw new Stopped()
      // While something was built, nobody read the keys. They come first now, and nobody waits for them.
      await new Promise(done => setTimeout(done, 100))
      if (over) throw new Stopped()
      const said = new Promise(done => { answer = done })
      output.write(`${text} `)
      return (await Promise.race([stopped, said])).trim()
    },
    /** Until this, another Ctrl+C changes nothing, so that what was made can still be taken away. */
    close: () => { process.off('SIGINT', stop); reader.off('close', stop).close() }
  }
}

/** A file that is not there yet. Nobody does these tasks for the first time twice, so an earlier result is never replaced. */
export function newFile(folder) {
  for (let number = 1; ; number++) {
    const file = join(folder, `tasks-result${number === 1 ? '' : `-${number}`}.md`)
    if (!existsSync(file)) return file
  }
}

const note = text => (text || 'none').replaceAll('|', '\\|')
const cell = done => done ? note(`${done.seconds} s${done.sure ? ' (so short that it was asked about)' : ''}${done.missing === undefined ? ' (how it ended was not looked at)' : done.missing.length ? ` (left before it was as asked: ${done.missing.join(' ')})` : ''}`) : 'not done'
export const report = ({ results, merge }) => [
  '| Task | New panel | SSIS Studio | Remarks on the new panel | Remarks on SSIS Studio | At least as quick and clear? |', '| --- | --- | --- | --- | --- | --- |',
  ...results.map(({ panel, studio, verdict }, index) => `| ${index + 1}. ${tasks[index].name} | ${cell(panel)} | ${cell(studio)} | ${panel ? note(panel.remark) : 'not done'} | ${studio ? note(studio.remark) : 'not done'} | ${verdict === undefined ? 'not done' : note(verdict || 'not given')} |`),
  '', `Merge and its SQL: ${merge === undefined ? 'not done' : merge || 'no remark'}`, ''
].join('\n')

const fault = 'Look at the first thing you change: this editor can lose it, or mix it with the old text.'
/** The most likely reason, and what was saved cannot show it. */
const notSaved = {
  panel: 'What the window shows counts only after OK or Apply there.',
  studio: 'What the editor shows counts only after "Apply Changes" there, and then Ctrl+S in SSIS Studio.'
}
const toBoxes = 'Click "Open Control Flow Designer", and then the tab "Data Flow".'
const reopened = {
  panel: '  The window was closed, so it opens again now, with what was applied last.',
  studio: `  SSIS Studio was closed, so it opens again now, with what was saved last. ${toBoxes}`
}
const opening = '  The window of the new panel is being opened. Wait for the next question.'
/** What to do, from the command line: the numbers of the tasks and "merge". Nothing means all. */
export function chosen(words) {
  const all = [...tasks.keys()], wrong = words.find(word => word !== 'merge' && !all.some(index => String(index + 1) === word))
  if (wrong !== undefined) throw new Error(`There is no task ${wrong}.`)
  return words.length ? { only: all.filter(index => words.includes(String(index + 1))), merge: words.includes('merge') } : { only: all, merge: true }
}

/** Leads through the tasks. `openPanel(index)` gives the window of the new panel, and `studio(index)` that of SSIS Studio. Their
 * `missing` says in words what is not yet as the task asks, and their `again` opens the window once more if it was closed, and
 * says whether it did. Whatever is known is written into `file` at once. `clock` gives milliseconds. */
export async function lead({ ask, say = console.log, file, only = [...tasks.keys()], merge = true, openPanel, studio, clock = () => performance.now() }) {
  const found = { results: tasks.map(() => ({})) }
  const keep = () => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, report(found)) }
  async function time(index, program, what, { missing, again }) {
    await ask(`${what}\n  Press Enter here when you start.`)
    const done = {}
    // Only the time in which somebody works on the task counts, and not the time for reading what is missing.
    const goOn = async () => {
      if (!await again()) return
      say(reopened[program])
      // The new panel is there when `again` ends. SSIS Studio still has to start, and that is nobody's work on the task.
      if (program === 'studio') await ask('  Press Enter here when you see the boxes again. The time goes on then.')
    }
    for (let spent = 0; ;) {
      const began = clock()
      await ask('  Press Enter here when you are done.')
      spent += clock() - began
      if (spent < 2000) {
        if (!/^yes$/i.test(await ask(`  That was only ${(spent / 1000).toFixed(1)} s. Write yes if the task is really done. Just press Enter to go on with it:`))) { await goOn(); continue }
        done.sure = true
      } else delete done.sure
      done.seconds = Math.round(spent / 1000)
      found.results[index][program] = done
      keep()
      if (program === 'studio') await ask('  Now press Ctrl+S in SSIS Studio, so that this program can see how the task ended. Then press Enter here.')
      done.missing = await missing()
      keep()
      if (!done.missing.length) { say('  The task ended as asked.'); break }
      say(`  The task is not yet as asked:\n${done.missing.map(text => `    - ${text}`).join('\n')}\n  ${notSaved[program]}`)
      if (/^leave$/i.test(await ask('  Press Enter to go on with it, and the time goes on too. Or write leave to leave it like this:'))) break
      await goOn()
    }
    done.remark = await ask(`  ${done.seconds} s. Write what you noticed, or just press Enter:`)
    keep()
    return done
  }
  if (only.length) await ask(`
SSIS Studio opens with the package LoadOrders. It is not your own Varia, and it shares no settings with it.
  1. ${toBoxes}
  2. You see three boxes called Task 1, Task 2 and Task 3. A double click on a box opens its editor.
SSIS Studio has a known fault. Each time an editor opens, it can lose the first change you make in a list or a text field. A
list jumps back to the old value. A text field loses the first letter, or keeps its old text in front of the new one. Look
at the field, and put it right.
Press Enter here when you see the boxes.`)
  for (const index of only) {
    const task = tasks[index]
    say(`\nTask ${index + 1}. ${task.text}`)
    const inPanel = async () => {
      say(opening)
      const panel = await openPanel(index)
      await time(index, 'panel', `  New panel: use the window that opens now, and end with "OK".${index ? `\n  It starts where task ${index} ends if it is done as asked, whatever you did there.` : ''}`, panel)
      await panel.close()
    }
    const inStudio = async () => {
      const program = studio(index)
      if (await program.again()) say(reopened.studio)
      await time(index, 'studio', `  SSIS Studio: double-click the box Task ${index + 1}, and end with "Apply Changes".\n  ${fault}`, program)
    }
    // Whoever has done a task once is quicker the next time, so the two take turns at being first.
    for (const run of index % 2 ? [inStudio, inPanel] : [inPanel, inStudio]) await run()
    found.results[index].verdict = await ask(`  Task ${index + 1}: is the new panel at least as quick and clear as SSIS Studio? Write yes or no, and why if you like:`)
    keep()
  }
  if (!merge) return report(found)
  say(opening)
  const panel = await openPanel(2)
  found.merge = await ask(`
Only in the new panel, without a time: change the step to a merge with the key OrderNo, and look at its Exact SQL.
You need not press OK for that.
Write what you noticed, or just press Enter:`)
  keep()
  await panel.close()
  return report(found)
}
