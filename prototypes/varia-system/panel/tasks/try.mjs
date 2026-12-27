// Leads a person through the three tasks in both programs, and takes the time: node prototypes/varia-system/panel/tasks/try.mjs
// SSIS Studio is the app of this repository, with a profile folder of its own. The scratch database goes away at the end.
import { spawn } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { connectionText, launch, prepare, repository, savedStep, tool, work } from '../project.mjs'
import { makePanelTask, makeStudioPackage, panelValues, studioSaved, studioValues, tasks } from './tasks.mjs'

const { VARIA_TEST_SQL_SERVER: server = 'localhost', VARIA_TEST_SQL_USER: user, VARIA_TEST_SQL_PASSWORD: password } = process.env, env = { ...process.env, VARIA_TEST_SQL_SERVER: server }
delete env.ELECTRON_RUN_AS_NODE
// An app that nobody tests uses the Debug build of its backend.
await prepare('npm run backend:build', 'npx electron-vite build')
const { default: electron } = await import('electron')

const input = createInterface({ input: process.stdin }), lines = input[Symbol.asyncIterator]()
async function ask(text) {
  process.stdout.write(`${text} `)
  const { value, done } = await lines.next()
  if (done) throw new Error('Stopped.')
  return value.trim()
}
const windows = new Set()
function open(args, env, cwd) {
  const child = spawn(electron, args, { env, cwd, stdio: 'ignore' })
  windows.add(child)
  child.on('exit', () => windows.delete(child)).on('error', error => console.error(error.message))
  return { close: () => new Promise(done => { if (!windows.has(child)) { done(); return } child.on('exit', done); child.kill() }) }
}
// Ctrl+C ends the questions, and what is made here is still taken away.
process.on('SIGINT', () => {})

const database = tool('Scratch', ['make'], { env }).trim(), connections = { warehouse: connectionText({ server, database, user, password }) }
const folder = join(work, 'try'), studioFolder = join(work, 'try-studio'), results = tasks.map(() => ({}))
async function time(what) {
  await ask(`${what}\n  Press Enter here when you start.`)
  const began = performance.now()
  await ask('  Press Enter here when you are done.')
  const seconds = Math.round((performance.now() - began) / 1000)
  return { seconds, remark: await ask(`  ${seconds} s. Write what you noticed, or just press Enter:`) }
}
async function openPanel(index) {
  await makePanelTask(folder, index, connections)
  const { args, env } = launch(folder, 'write', connections), panel = open(args, env)
  for (const end = Date.now() + 30_000; !existsSync(join(folder, 'step.json')) || !existsSync(join(folder, 'open.pid'));) {
    if (Date.now() > end) throw new Error('The window of the new panel did not open.')
    await new Promise(done => setTimeout(done, 100))
  }
  return panel
}

try {
  const file = makeStudioPackage(join(studioFolder, 'package'), { server, database })
  rmSync(join(studioFolder, 'profile'), { recursive: true, force: true })
  open(['.', `--user-data-dir=${join(studioFolder, 'profile')}`, file], env, repository)
  await ask(`
SSIS Studio opens with the package LoadOrders. It is not your own Varia, and it shares no settings with it.
  1. Click "Open Control Flow Designer", and then the tab "Data Flow".
  2. You see three boxes called Task 1, Task 2 and Task 3. A double click on a box opens its editor.
Press Enter here when you see them.`)
  for (const [index, task] of tasks.entries()) {
    console.log(`\nTask ${index + 1}. ${task.text}`)
    const inPanel = async () => {
      const panel = await openPanel(index)
      results[index].panel = await time('  New panel: use the window that opens now. It saves by itself.')
      // Only what the task asked for. Somebody may also press what is chosen already.
      const { values } = savedStep(folder), add = { mode: 'fixed', value: 'Add' }
      results[index].panel.asked = Object.entries(panelValues[index + 1]).every(([name, wanted]) => isDeepStrictEqual(values[name], wanted)) && isDeepStrictEqual(values.Mode ?? add, add)
      await panel.close()
    }
    const inStudio = async () => { results[index].studio = await time(`  SSIS Studio: double-click the box Task ${index + 1}, and end with "Apply Changes".`) }
    // Whoever has done a task once is quicker the next time, so the two take turns at being first.
    for (const run of index % 2 ? [inStudio, inPanel] : [inPanel, inStudio]) await run()
  }
  await ask('\nPress Ctrl+S in SSIS Studio, so that this program can see how the tasks ended there. Then press Enter here.')
  // Somebody may have saved nothing, or given a box another name.
  for (const index of tasks.keys()) try {
    const { connection, table, keepIdentity, lock, rows, to } = studioSaved(file, index), wanted = studioValues[index + 1], plain = name => name.replace(/[[\]]/g, '').replace(/^dbo\./i, '').toLowerCase()
    results[index].studio.asked = connection && plain(table) === 'orders' && keepIdentity === wanted.keepIdentity && isDeepStrictEqual(to, wanted.to) && (index === 0 || lock === wanted.lock && rows === wanted.rows)
  } catch { results[index].studio.asked = false }
  const panel = await openPanel(2)
  const merge = await ask(`
Only in the new panel, without a time: change the step to a merge with the key OrderNo, and look at its Exact SQL.
Write what you noticed, or just press Enter:`)
  await panel.close()
  const verdict = await ask('\nIs the new panel at least as quick and clear as the one in SSIS Studio? Write your answer:')

  const cell = ({ seconds, asked }) => `${seconds} s${asked ? '' : ' (not saved, or did not end as asked)'}`, note = text => (text || 'none').replaceAll('|', '\\|')
  const report = [
    '| Task | New panel | SSIS Studio | Remarks on the new panel | Remarks on SSIS Studio |', '| --- | --- | --- | --- | --- |',
    ...results.map(({ panel, studio }, index) => `| ${index + 1}. ${tasks[index].name} | ${cell(panel)} | ${cell(studio)} | ${note(panel.remark)} | ${note(studio.remark)} |`),
    '', `Merge and its SQL: ${merge || 'no remark'}`, '', `Verdict: ${verdict || 'not given'}`, ''
  ].join('\n'), kept = join(work, 'tasks-result.md')
  writeFileSync(kept, report)
  console.log(`\n${report}\nThis is also in ${kept}`)
} catch (error) {
  if (error.message !== 'Stopped.') throw error
  console.log('\nStopped. Nothing was written down.')
} finally {
  input.close()
  for (const child of windows) child.kill()
  tool('Scratch', ['drop', database], { env })
  console.log(`Dropped ${database}.`)
}
