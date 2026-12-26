// Builds the parts and makes a small project folder, as the app would have one: the compiled extensions, their saved
// descriptions, what the graph around the step knows, and the step itself once somebody changes it.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const here = dirname(fileURLToPath(import.meta.url))
const repository = resolve(here, '../../..')
export const work = join(repository, 'artifacts/varia-panel')
const built = (folder, name) => join(here, folder, 'bin/Release/net11.0', name)
export const extensions = { SqlServer: 'extensions/sql-server', Parcels: 'extensions/parcels', Tripwire: 'extensions/tripwire' }
export const steps = { write: 'SqlServer.WriteToSqlServer', labels: 'Parcels.PrintLabels', watched: 'Tripwire.Watched' }

// Build servers of .NET would stay behind and keep the output open, and then the build never seems to end.
const quiet = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', UseSharedCompilation: 'false', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' }
function run(program, args, { env = process.env, ...options } = {}) {
  const { status, stdout, stderr, error } = spawnSync(program, args, { cwd: here, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...env, ...quiet }, ...options })
  if (error || status) throw new Error(`${program} ${args.slice(0, 2).join(' ')} failed: ${error?.message ?? `${stdout}\n${stderr}`}`)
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

/** The graph around the step is made up: the rows that arrive, and three variables. */
const context = names => ({
  connections: names.map(name => ({ name, kind: 'sql-server' })),
  variables: [
    { name: 'batchSize', type: 'int', value: '20000', origin: 'from environment Test' },
    { name: 'targetTable', type: 'string', value: 'dbo.Orders', origin: 'from environment Test' },
    { name: 'filesFound', type: 'int', origin: 'set by Count files when it runs' }
  ],
  incoming: [{ name: 'order_no', type: 'string' }, { name: 'CustomerId', type: 'int' }, { name: 'amount', type: 'decimal' }, { name: 'Region', type: 'string' }, { name: 'old_id', type: 'int' }, { name: 'Name', type: 'string' }]
})

/** Makes the folder of a project from nothing. `connections` has the text of each connection by its name. */
export function makeProject(folder, connections) {
  rmSync(folder, { recursive: true, force: true })
  refresh(folder, connections)
}
/** Renews everything in the project except the step that the user has filled in. */
export function refresh(folder, connections) {
  mkdirSync(join(folder, 'descriptions'), { recursive: true })
  for (const name of Object.keys(extensions)) {
    writeFileSync(join(folder, 'descriptions', `${name}.json`), describe(compiled(name)))
    rmSync(join(folder, 'extensions', name), { recursive: true, force: true })
    cpSync(dirname(compiled(name)), join(folder, 'extensions', name), { recursive: true })
  }
  writeFileSync(join(folder, 'context.json'), JSON.stringify(context(Object.keys(connections)), null, 2))
}

/** What Electron is started with. */
export function launch(folder, step, connections, more = {}) {
  // A terminal inside an Electron app may pass this on, and then Electron starts as plain Node.
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  const start = { project: folder, extensions: Object.keys(extensions), step: steps[step], host: built('host', 'Host.dll'), page: join(work, 'page'), connections, ...more }
  return { args: [join(here, 'app/main.mjs')], env: { ...env, VARIA_PANEL_START: JSON.stringify(start) } }
}
export const savedStep = folder => JSON.parse(readFileSync(join(folder, 'step.json'), 'utf8'))

const quote = value => `"${String(value).replaceAll('"', '""')}"`
export function connectionText({ server, database, user, password }) {
  return [`Server=${quote(server)}`, `Database=${quote(database)}`, 'TrustServerCertificate=True', user ? `User ID=${quote(user)};Password=${quote(password)}` : 'Integrated Security=True'].join(';')
}
