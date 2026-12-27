// The conversation of try.mjs: what it asks, in which order, and what it writes down. The programs and the database come from
// outside, so the tests can go through all of it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { tasks } from './tasks.mjs'

export class Stopped extends Error { constructor() { super('Stopped.') } }

/** Asks one question after another. Ctrl+C, or the end of the input, ends the one that waits with `Stopped`. */
export function questions(input = process.stdin, output = process.stdout) {
  const reader = createInterface({ input }), lines = reader[Symbol.asyncIterator](), { promise: stopped, reject } = Promise.withResolvers()
  let over = false
  const stop = () => { over = true; reject(new Stopped()) }
  // Nobody may be waiting when it comes.
  stopped.catch(() => {})
  process.on('SIGINT', stop)
  return {
    /** For work between two questions. */
    goOn: () => { if (over) throw new Stopped() },
    async ask(text) {
      if (over) throw new Stopped()
      output.write(`${text} `)
      const { value, done } = await Promise.race([stopped, lines.next()])
      if (done) throw new Stopped()
      return value.trim()
    },
    /** Until this, another Ctrl+C changes nothing, so that what was made can still be taken away. */
    close: () => { process.off('SIGINT', stop); reader.close() }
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
const cell = done => done ? `${done.seconds} s${done.asked === undefined ? ' (how it ended was not looked at)' : done.asked ? '' : ' (not saved, or did not end as asked)'}` : 'not done'
export const report = ({ results, merge }) => [
  '| Task | New panel | SSIS Studio | Remarks on the new panel | Remarks on SSIS Studio | At least as quick and clear? |', '| --- | --- | --- | --- | --- | --- |',
  ...results.map(({ panel, studio, verdict }, index) => `| ${index + 1}. ${tasks[index].name} | ${cell(panel)} | ${cell(studio)} | ${panel ? note(panel.remark) : 'not done'} | ${studio ? note(studio.remark) : 'not done'} | ${verdict === undefined ? 'not done' : note(verdict || 'not given')} |`),
  '', `Merge and its SQL: ${merge === undefined ? 'not done' : merge || 'no remark'}`, ''
].join('\n')

const fault = 'Look at the first thing you change: this editor can lose it, or mix it with the old text.'

/** Leads through the tasks. `openPanel(index)` gives a window with `endedAsAsked` and `close`. Whatever is known is written into `file` at once. */
export async function lead({ ask, say = console.log, file, openPanel, studioEndedAsAsked }) {
  const found = { results: tasks.map(() => ({})) }
  const keep = () => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, report(found)) }
  async function time(index, program, what) {
    await ask(`${what}\n  Press Enter here when you start.`)
    const began = performance.now()
    await ask('  Press Enter here when you are done.')
    const done = found.results[index][program] = { seconds: Math.round((performance.now() - began) / 1000) }
    keep()
    done.remark = await ask(`  ${done.seconds} s. Write what you noticed, or just press Enter:`)
    keep()
    return done
  }
  await ask(`
SSIS Studio opens with the package LoadOrders. It is not your own Varia, and it shares no settings with it.
  1. Click "Open Control Flow Designer", and then the tab "Data Flow".
  2. You see three boxes called Task 1, Task 2 and Task 3. A double click on a box opens its editor.
SSIS Studio has a known fault. Each time an editor opens, it can lose the first change you make in a list or a text field. A
list jumps back to the old value. A text field loses the first letter, or keeps its old text in front of the new one. Look
at the field, and put it right.
Press Enter here when you see the boxes.`)
  for (const [index, task] of tasks.entries()) {
    say(`\nTask ${index + 1}. ${task.text}`)
    const inPanel = async () => {
      const panel = await openPanel(index)
      const done = await time(index, 'panel', '  New panel: use the window that opens now. It saves by itself.')
      done.asked = panel.endedAsAsked()
      keep()
      await panel.close()
    }
    const inStudio = () => time(index, 'studio', `  SSIS Studio: double-click the box Task ${index + 1}, and end with "Apply Changes".\n  ${fault}`)
    // Whoever has done a task once is quicker the next time, so the two take turns at being first.
    for (const run of index % 2 ? [inStudio, inPanel] : [inPanel, inStudio]) await run()
    found.results[index].verdict = await ask(`  Task ${index + 1}: is the new panel at least as quick and clear as SSIS Studio? Write yes or no, and why if you like:`)
    keep()
  }
  await ask('\nPress Ctrl+S in SSIS Studio, so that this program can see how the tasks ended there. Then press Enter here.')
  for (const index of tasks.keys()) found.results[index].studio.asked = studioEndedAsAsked(index)
  keep()
  const panel = await openPanel(2)
  found.merge = await ask(`
Only in the new panel, without a time: change the step to a merge with the key OrderNo, and look at its Exact SQL.
Write what you noticed, or just press Enter:`)
  keep()
  await panel.close()
  return report(found)
}
