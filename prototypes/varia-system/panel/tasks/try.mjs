// Leads a person through the three tasks in both programs, and takes the time: node prototypes/varia-system/panel/tasks/try.mjs
// Only some of them: node prototypes/varia-system/panel/tasks/try.mjs 2 3 merge
// SSIS Studio is the app of this repository, with a profile folder of its own. The scratch database goes away at the end.
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { connectionText, launch, prepare, remove, repository, savedStep, tool, work } from '../project.mjs'
import { chosen, lead, newFile, questions, Stopped } from './guide.mjs'
import { makePanelTask, makeStudioPackage, panelMissing, studioMissing, studioSaved } from './tasks.mjs'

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
  return { close: () => new Promise(done => { if (!windows.has(child)) { done(); return } child.on('exit', done); child.kill() }) }
}

/** Both programs save a moment after the last change, so what is missing is looked at for a while. */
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
  const { args, env } = launch(folder, 'write', connections), panel = open(args, env)
  for (const end = Date.now() + 30_000; !existsSync(join(folder, 'step.json')) || !existsSync(join(folder, 'open.pid'));) {
    goOn()
    if (Date.now() > end) throw new Error('The window of the new panel did not open.')
    await new Promise(done => setTimeout(done, 100))
  }
  return {
    // A window that is killed cannot take back its mark.
    close: async () => { await panel.close(); remove(join(folder, 'open.pid')) },
    missing: () => whatIsMissing(() => panelMissing(index, savedStep(folder)))
  }
}

try {
  const file = makeStudioPackage(join(studioFolder, 'package'), { server, database }), made = statSync(join(studioFolder, 'package', 'LoadOrders.dtsx')).mtimeMs
  remove(join(studioFolder, 'profile'))
  if (choice.only.length) open(['.', `--user-data-dir=${join(studioFolder, 'profile')}`, file], env, repository)
  const report = await lead({
    ask, file: kept, ...choice, openPanel,
    async studioMissing(index) {
      const missing = await whatIsMissing(() => studioMissing(index, studioSaved(file, index)))
      return missing.length && statSync(file).mtimeMs === made ? ['The package has never been saved. Press "Apply Changes" in the editor, and then Ctrl+S.', ...missing] : missing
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
