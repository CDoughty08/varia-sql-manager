// Leads a person through the three tasks in both programs, and takes the time: node prototypes/varia-system/panel/tasks/try.mjs
// Only some of them: node prototypes/varia-system/panel/tasks/try.mjs 2 3 merge
// SSIS Studio is the app of this repository, with a profile folder of its own. The scratch database goes away at the end.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { connectionText, launch, prepare, remove, repository, tool, work } from '../project.mjs'
import { chosen, lead, newFile, questions, Stopped } from './guide.mjs'
import { makePanelTask, makeStudioPackage, panelLeft, studioLeft } from './tasks.mjs'

let choice
try { choice = chosen(process.argv.slice(2)) } catch (error) { console.error(`${error.message}\nUsage: node prototypes/varia-system/panel/tasks/try.mjs [1] [2] [3] [merge]`); process.exit(2) }

const { VARIA_TEST_SQL_SERVER: server = 'localhost', VARIA_TEST_SQL_USER: user, VARIA_TEST_SQL_PASSWORD: password } = process.env, env = { ...process.env, VARIA_TEST_SQL_SERVER: server }
delete env.ELECTRON_RUN_AS_NODE
// An app that nobody tests uses the Debug build of its backend.
await prepare('npm run backend:build', 'npx electron-vite build')
const { default: electron } = await import('electron')

const windows = new Set()
function open(args, env, cwd) {
  const child = spawn(electron, args, { env, cwd, stdio: 'ignore' })
  windows.add(child)
  child.on('exit', () => windows.delete(child)).on('error', error => { windows.delete(child); console.error(error.message) })
  return { isOpen: () => windows.has(child), close: () => new Promise(done => { if (!windows.has(child)) { done(); return } child.on('exit', done); child.kill() }) }
}

/** A program may still be writing, so what is missing is looked at for a while. */
async function whatIsMissing(look) {
  for (const end = Date.now() + 3000; ;) {
    let missing
    try { missing = look() } catch (error) { missing = [`What was saved cannot be read: ${error.message}`] }
    if (!missing.length || Date.now() > end) return missing
    await new Promise(done => setTimeout(done, 100))
  }
}
const { ask, goOn, close } = questions()
const database = tool('Scratch', ['make'], { env }).trim(), connections = { warehouse: connectionText({ server, database, user, password }) }
const studioFolder = join(work, 'try-studio'), kept = newFile(work)
let opened = 0
async function openPanel(index) {
  // Each window gets a folder of its own, because the one before may still be letting go of its files.
  const folder = join(work, `try-${++opened}`)
  await makePanelTask(folder, index, connections)
  goOn()
  const shown = join(folder, 'shown'), missing = panelLeft(folder, index)
  let panel
  async function show() {
    remove(shown)
    const { args, env } = launch(folder, 'write', connections, { shown })
    panel = open(args, env)
    for (const end = Date.now() + 30_000; !existsSync(shown);) {
      goOn()
      if (Date.now() > end) throw new Error('The window of the new panel did not open.')
      await new Promise(done => setTimeout(done, 100))
    }
  }
  await show()
  return {
    // A window that is killed cannot take back its mark.
    close: async () => { await panel.close(); remove(join(folder, 'open.pid')) },
    // OK, Cancel and the cross close it, and the task may still go on.
    again: async () => { if (panel.isOpen()) return false; await show(); return true },
    missing: () => whatIsMissing(missing)
  }
}

try {
  const file = makeStudioPackage(join(studioFolder, 'package'), { server, database }), openStudio = () => open(['.', `--user-data-dir=${join(studioFolder, 'profile')}`, file], env, repository)
  remove(join(studioFolder, 'profile'))
  let program = choice.only.length ? openStudio() : undefined
  const report = await lead({
    ask, file: kept, ...choice, openPanel,
    studio(index) {
      const missing = studioLeft(file, index)
      return { missing: () => whatIsMissing(missing), again() { if (program.isOpen()) return false; program = openStudio(); return true } }
    }
  })
  console.log(`\n${report}\nThis is also in ${kept}`)
} catch (error) {
  console.log(`\n${error.message}`)
  if (!(error instanceof Stopped)) process.exitCode = 1
  console.log(existsSync(kept) ? `What was done until then is in ${kept}` : 'Nothing was done yet, so nothing was written down.')
} finally {
  for (const child of windows) child.kill()
  tool('Scratch', ['drop', database], { env })
  console.log(`Dropped ${database}.`)
  close()
}
// After Ctrl+C, Windows still waits for a line from the terminal, and Node would wait with it.
process.exit()
