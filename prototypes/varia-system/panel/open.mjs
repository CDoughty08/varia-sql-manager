// Opens the panel in a window: node prototypes/varia-system/panel/open.mjs
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build, connectionText, here, launch, makeProject, refresh, steps, tool, work } from './project.mjs'

const usage = `Usage: node prototypes/varia-system/panel/open.mjs [options]
  --server <name>     the SQL Server of the connection "warehouse" (localhost)
  --database <name>   its database (master)
  --scratch           make a scratch database with a few tables there, and drop it when the window is closed
  --step <name>       ${Object.keys(steps).join(', ')} (write)
  --new               start with an empty step instead of the one from last time
  --without           leave the compiled extension out, as if it were not installed
VARIA_TEST_SQL_SERVER, _USER and _PASSWORD are used if they are set. Otherwise it signs in with Windows.`

let options
try { options = parseArgs({ options: { server: { type: 'string' }, database: { type: 'string' }, scratch: { type: 'boolean' }, step: { type: 'string', default: 'write' }, new: { type: 'boolean' }, without: { type: 'boolean' }, help: { type: 'boolean' } } }).values } catch (error) { console.error(`${error.message}\n${usage}`); process.exit(2) }
if (options.help || !steps[options.step]) { console.log(usage); process.exit(options.help ? 0 : 2) }

const repository = resolve(here, '../../..')
const install = command => { console.log(`Running ${command}`); if (spawnSync(command, { cwd: repository, shell: true, stdio: 'inherit' }).status !== 0) process.exit(1) }
if (!existsSync(join(repository, 'node_modules/vite'))) install('npm ci --no-audit --no-fund')
if (!existsSync(join(repository, 'node_modules/electron/path.txt'))) install('node scripts/prepare-electron.mjs --install')
console.log('Building')
await build()
const server = options.server ?? process.env.VARIA_TEST_SQL_SERVER ?? 'localhost', env = { ...process.env, VARIA_TEST_SQL_SERVER: server }
let database = options.database ?? 'master', scratch
// Ctrl+C in the terminal also ends the window. Living on for a moment leaves the time to drop the database.
process.on('SIGINT', () => {})
try {
  if (options.scratch) {
    scratch = database = tool('Scratch', ['make'], { env }).trim()
    console.log(`Made the scratch database ${scratch}.`)
  }
  const connections = { warehouse: connectionText({ server, database, user: process.env.VARIA_TEST_SQL_USER, password: process.env.VARIA_TEST_SQL_PASSWORD }) }
  const folder = join(work, `project-${options.step}`)
  if (options.new || !existsSync(folder)) makeProject(folder, connections); else refresh(folder, connections)
  if (options.without) rmSync(join(folder, 'extensions'), { recursive: true, force: true })
  console.log('The window is open. This command ends when you close it.')
  const { default: electron } = await import('electron'), { args, env: started } = launch(folder, options.step, connections)
  process.exitCode = await new Promise((done, failed) => spawn(electron, args, { env: started, stdio: 'inherit' }).on('error', failed).on('exit', code => done(code ?? 1)))
} finally {
  if (scratch) { tool('Scratch', ['drop', scratch], { env }); console.log(`Dropped ${scratch}.`) }
}
