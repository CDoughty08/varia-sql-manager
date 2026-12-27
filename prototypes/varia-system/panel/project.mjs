// Builds the parts and makes a small project folder, as the app would have one: the compiled extensions, their saved
// descriptions, what the graph around the step knows, and the step itself once somebody changes it.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const here = dirname(fileURLToPath(import.meta.url))
export const repository = resolve(here, '../../..')
export const work = join(repository, 'artifacts/varia-panel')
const built = (folder, name) => join(here, folder, 'bin/Release/net11.0', name)
export const extensions = { SqlServer: 'extensions/sql-server', Loops: 'extensions/loops', Files: 'extensions/files', Parcels: 'extensions/parcels', Tripwire: 'extensions/tripwire' }
export const steps = { write: 'SqlServer.WriteToSqlServer', loop: 'Loops.ForEach', file: 'Files.ReadTextFile', labels: 'Parcels.PrintLabels', watched: 'Tripwire.Watched', careless: 'Tripwire.Careless' }

// Build servers of .NET would stay behind and keep the output open, and then the build never seems to end.
const quiet = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', UseSharedCompilation: 'false', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' }
function run(program, args, { env = process.env, ...options } = {}) {
  const { status, stdout, stderr, error } = spawnSync(program, args, { cwd: here, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...env, ...quiet }, ...options })
  if (status !== 0) throw new Error(`${program} ${args.slice(0, 2).join(' ')} failed: ${error?.message ?? `${stdout}\n${stderr}`}`)
  return stdout
}
/** Runs one of the small .NET programs of this proof. */
export const tool = (name, args, options) => run('dotnet', [built(name.toLowerCase(), `${name}.dll`), ...args], options)
export const describe = file => tool('Reader', [file])
export const compiled = name => built(extensions[name], `${name}.dll`)

export async function build() {
  if (!existsSync(join(repository, 'node_modules/vite'))) throw new Error('Run npm ci in the folder of the repository first.')
  run('dotnet', ['build', 'panel.slnx', '--configuration', 'Release', '--nologo', '--verbosity', 'quiet'])
  run(process.execPath, [join(repository, 'node_modules/typescript/bin/tsc'), '--project', 'app/tsconfig.json'])
  const [{ build: bundle }, { default: react }] = await Promise.all([import('vite'), import('@vitejs/plugin-react')])
  await bundle({ root: join(here, 'app/page'), base: './', configFile: false, logLevel: 'error', plugins: [react()], build: { outDir: join(work, 'page'), emptyOutDir: true, target: 'esnext', chunkSizeWarningLimit: 10_000 } })
}

/** For the programs that a person starts: installs what is missing in the repository, and builds. */
export async function prepare(...commands) {
  const missing = [['node_modules/vite', 'npm ci --no-audit --no-fund'], ['node_modules/electron/path.txt', 'node scripts/prepare-electron.mjs --install']].filter(([file]) => !existsSync(join(repository, file)))
  for (const command of [...missing.map(([, install]) => install), ...commands]) {
    console.log(`Running ${command}`)
    if (spawnSync(command, { cwd: repository, shell: true, stdio: 'inherit' }).status !== 0) throw new Error(`${command} failed.`)
  }
  console.log('Building the panel')
  await build()
}

/** Removes a folder. Windows holds the files of a program for a moment after it has ended, so this waits for them. */
export function remove(folder) {
  for (let left = 100; ; left--) {
    try { rmSync(folder, { recursive: true, force: true }); return } catch (error) { if (!left || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  }
}

/** The graph around the step is made up: the rows that arrive, and some variables. */
const context = (names, incoming) => ({
  connections: [...names.map(name => ({ name, kind: 'sql-server' })), { name: 'landing', kind: 'files' }],
  variables: [
    { name: 'batchSize', type: 'int', value: '20000', origin: 'from environment Test' },
    { name: 'targetTable', type: 'string', value: 'dbo.Orders', origin: 'from environment Test' },
    { name: 'filesFound', type: 'int', origin: 'set by Count files when it runs' },
    { name: 'files', type: 'list<StoredFile>', origin: 'set by Find files when it runs' },
    { name: 'regions', type: 'list<string>', origin: 'set by Read regions when it runs' }
  ],
  incoming: incoming ?? [{ name: 'order_no', type: 'string' }, { name: 'CustomerId', type: 'int' }, { name: 'amount', type: 'decimal' }, { name: 'Region', type: 'string' }, { name: 'old_id', type: 'int' }, { name: 'Name', type: 'string' }]
})

/** A window says in this file which process it is. If it did not end well, the process is gone and the file means nothing. */
export function refuseIfOpen(folder) {
  const file = join(folder, 'open.pid')
  if (!existsSync(file)) return
  try { process.kill(Number(readFileSync(file, 'utf8')), 0) } catch (error) { if (error.code !== 'EPERM') return }
  throw new OpenElsewhere(`This step is open in another window. Close that one first. If there is none, delete ${file}.`)
}
export class OpenElsewhere extends Error {}

/** Makes the folder of a project from nothing. `connections` has the text of each connection by its name, and `incoming` the
 * rows that arrive, if they are other ones than usual. */
export function makeProject(folder, connections, incoming) {
  refuseIfOpen(folder)
  remove(folder)
  refresh(folder, connections, incoming)
}
/** Renews everything in the project except the step that the user has filled in. */
export function refresh(folder, connections, incoming) {
  refuseIfOpen(folder)
  mkdirSync(join(folder, 'descriptions'), { recursive: true })
  for (const name of Object.keys(extensions)) {
    writeFileSync(join(folder, 'descriptions', `${name}.json`), describe(compiled(name)))
    remove(join(folder, 'extensions', name))
    cpSync(dirname(compiled(name)), join(folder, 'extensions', name), { recursive: true })
  }
  writeFileSync(join(folder, 'context.json'), JSON.stringify(context(Object.keys(connections), incoming), null, 2))
  // The connection called landing. Files that the user put there stay.
  cpSync(join(here, 'samples'), join(folder, 'files'), { recursive: true, force: false })
}

/** What Electron is started with. */
export function launch(folder, step, connections, more = {}) {
  // A terminal inside an Electron app may pass this on, and then Electron starts as plain Node.
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  const start = { project: folder, extensions: Object.keys(extensions), step: steps[step], host: built('host', 'Host.dll'), page: join(work, 'page'), connections: { ...connections, landing: join(folder, 'files') }, ...more }
  return { args: [join(here, 'app/main.mjs')], env: { ...env, VARIA_PANEL_START: JSON.stringify(start) } }
}
export const savedStep = folder => JSON.parse(readFileSync(join(folder, 'step.json'), 'utf8'))

const quote = value => `"${String(value).replaceAll('"', '""')}"`
export function connectionText({ server, database, user, password }) {
  return [`Server=${quote(server)}`, `Database=${quote(database)}`, 'TrustServerCertificate=True', user ? `User ID=${quote(user)};Password=${quote(password)}` : 'Integrated Security=True'].join(';')
}
