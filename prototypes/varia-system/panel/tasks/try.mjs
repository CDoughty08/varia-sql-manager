// Leads a person through the three tasks in both programs, and takes the time: node prototypes/varia-system/panel/tasks/try.mjs
// SSIS Studio is the app of this repository, with a profile folder of its own. The scratch database goes away at the end.
import { spawn } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { connectionText, launch, prepare, remove, repository, savedStep, tool, work } from '../project.mjs'
import { lead, newFile, questions, Stopped } from './guide.mjs'
import { makePanelTask, makeStudioPackage, panelValues, studioSaved, studioValues } from './tasks.mjs'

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
    // Only what the task asked for. Somebody may also press what is chosen already.
    endedAsAsked() {
      const { values } = savedStep(folder), add = { mode: 'fixed', value: 'Add' }
      return Object.entries(panelValues[index + 1]).every(([name, wanted]) => isDeepStrictEqual(values[name], wanted)) && isDeepStrictEqual(values.Mode ?? add, add)
    }
  }
}

try {
  const file = makeStudioPackage(join(studioFolder, 'package'), { server, database })
  remove(join(studioFolder, 'profile'))
  open(['.', `--user-data-dir=${join(studioFolder, 'profile')}`, file], env, repository)
  const report = await lead({
    ask, file: kept, openPanel,
    studioEndedAsAsked(index) {
      // Somebody may have saved nothing, or given a box another name.
      try {
        const { connection, table, keepIdentity, lock, rows, to } = studioSaved(file, index), wanted = studioValues[index + 1], plain = name => name.replace(/[[\]]/g, '').replace(/^dbo\./i, '').toLowerCase()
        return connection && plain(table) === 'orders' && keepIdentity === wanted.keepIdentity && isDeepStrictEqual(to, wanted.to) && (index === 0 || lock === wanted.lock && rows === wanted.rows)
      } catch { return false }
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
