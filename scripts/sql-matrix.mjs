// Runs live .NET suites against SQL Server 2017, 2019 and 2022 containers, each version in a container of its own, so a change
// to SQL the backend runs is tried on the versions CI does not reach (CI's live job runs SQL Server 2022 only). An opt-in local
// check, not part of CI: docs/testing.md's "Version matrix" has the detail.
//
//   npm run test:live:matrix                             Query and Explorer (the object index) on 2017, 2019 and 2022
//   npm run test:live:matrix -- --versions 2017          one version
//   npm run test:live:matrix -- --suite Explorer,Login   other suites (names in LiveGroups.Suites)
//   npm run test:live:matrix -- --all                    every live suite
//
// Flags: --no-build (the last Release build), --keep (leave the containers running), --serial (one version at a time),
// --committed and --distro <name> (Windows only, as npm run test:smoke:wsl has them).
//
// On Linux (or macOS) it needs Docker or Podman (VARIA_CONTAINER_ENGINE picks one). On Windows it runs itself inside WSL through
// scripts/smoke-wsl.mjs's snapshot and clone, where Podman or Docker runs the containers: the agent shell cannot reach a WSL
// port over TCP, and the clone already has the toolchain (npm run test:smoke:wsl -- --setup). Each run makes a new sa password,
// passed to the containers and the checks only through the environment and never printed.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acquire, defaultDir } from './machine-lock.mjs'

const usage = 'usage: npm run test:live:matrix -- [--versions 2017,2019,2022] [--suite <name>[,<name>...] | --all] [--no-build] [--keep] [--serial] [--committed] [--distro <name>]'

/** The images, one per version: the latest cumulative update of each, as CI's live job takes 2022-latest. */
export const images = {
  2017: 'mcr.microsoft.com/mssql/server:2017-latest',
  2019: 'mcr.microsoft.com/mssql/server:2019-latest',
  2022: 'mcr.microsoft.com/mssql/server:2022-latest',
  2025: 'mcr.microsoft.com/mssql/server:2025-latest'
}

/** The versions a run takes by default. SQL Server 2016 has no Linux image: it is checked by hand before a release. */
export const defaultVersions = ['2017', '2019', '2022']

/** The suites a run takes by default: a connection's basics, then Object Explorer and the object index (Search Objects, the saved
 * index's reload, freshness, fingerprint hardening and the low-privilege index checks). */
export const defaultSuites = ['Query', 'Explorer']

/** Each version's own loopback port, so a kept container never clashes with another or with a local SQL Server. */
export const portOf = version => 14300 + Number(version) % 100

/** The container of a version. */
export const containerOf = version => `varia-matrix-${version}`

/** The command line as options; throws on anything it does not know. */
export function parseArgs(argv) {
  const options = { versions: [...defaultVersions], suites: [...defaultSuites], all: false, build: true, keep: false, serial: false, committed: false, distro: null, inWsl: false }
  let named = false
  const value = (index, flag) => {
    const next = argv[index]
    if (!next || next.startsWith('-')) throw new Error(`${flag} needs a value.`)
    return next
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--versions') {
      options.versions = value(++index, arg).split(',').map(version => version.trim())
      const unknown = options.versions.filter(version => !Object.hasOwn(images, version))
      if (unknown.length) throw new Error(`No image for SQL Server ${unknown.join(', ')}: take ${Object.keys(images).join(', ')}.`)
    } else if (arg === '--suite') {
      options.suites = value(++index, arg).split(',').map(suite => suite.trim())
      if (options.suites.some(suite => !/^\w+$/.test(suite))) throw new Error('Not a suite name in --suite.')
      named = true
    } else if (arg === '--all') options.all = true
    else if (arg === '--no-build') options.build = false
    else if (arg === '--keep') options.keep = true
    else if (arg === '--serial') options.serial = true
    else if (arg === '--committed') options.committed = true
    else if (arg === '--distro') options.distro = value(++index, arg)
    else if (arg === '--in-wsl') options.inWsl = true
    else throw new Error(`Unknown option ${arg}.`)
  }
  if (options.all && named) throw new Error('Give --all or --suite, not both.')
  options.versions = [...new Set(options.versions)]
  return options
}

/** A new sa password that meets SQL Server's policy (every character class), made once per run and never printed. */
export function password() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  return 'Vm7!' + Array.from({ length: 28 }, () => alphabet[randomInt(alphabet.length)]).join('')
}

/** `<engine> run` for a version. The password is named, never given: the engine reads MSSQL_SA_PASSWORD from its own environment. */
export function runArgs(version) {
  return ['run', '-d', '--name', containerOf(version), '-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_SA_PASSWORD', '-e', 'MSSQL_AGENT_ENABLED=true',
    '-e', 'MSSQL_MEMORY_LIMIT_MB=3072', '-p', `127.0.0.1:${portOf(version)}:1433`, images[version]]
}

/** How to remove kept containers from where the run was started: inside WSL when it came from Windows. */
export function keptHint(tool, options) {
  const remove = `${tool} rm -f ${options.versions.map(containerOf).join(' ')}`
  return options.inWsl ? `wsl ${process.env.WSL_DISTRO_NAME ? `-d ${process.env.WSL_DISTRO_NAME} ` : ''}-e ${remove}` : remove
}

/** The checks' arguments after `--`: the named suites, or every live suite as one group. */
export function testArgs(options) {
  return options.all ? ['--live-group', '1/1'] : ['--live-suite', options.suites.join(',')]
}

/** The checks' environment for a version: the container as the server, sa with this run's password, scratch and Agent on. */
export function testEnv(base, version, secret) {
  return { ...base, VARIA_TEST_SQL_SERVER: `127.0.0.1,${portOf(version)}`, VARIA_TEST_SQL_USER: 'sa', VARIA_TEST_SQL_PASSWORD: secret, VARIA_TEST_SQL_SCRATCH: '1', VARIA_TEST_SQL_AGENT: '1' }
}

const say = text => console.log(`[sql-matrix] ${text}`)
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** Docker or Podman, whichever answers (VARIA_CONTAINER_ENGINE first). */
function engine() {
  const wanted = process.env.VARIA_CONTAINER_ENGINE
  for (const name of wanted ? [wanted] : ['docker', 'podman']) {
    if (spawnSync(name, ['version'], { stdio: 'ignore' }).status === 0) return name
  }
  throw new Error(wanted ? `${wanted} does not answer.` : 'Neither docker nor podman answers: install one (Podman runs rootless in WSL).')
}

/**
 * Polls until `signsIn` answers true ('up'), the container stops running ('exited'), the deadline passes ('timeout'), or
 * `stop.stopped` is set because another version failed and the containers are going ('stopped'), so no loop outlives its run.
 */
export async function poll({ signsIn, running, stop, timeoutMs, wait = sleep, now = () => Date.now() }) {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    if (stop.stopped) return 'stopped'
    if (signsIn()) return 'up'
    if (running() === false) return 'exited'
    await wait(2000)
  }
  return stop.stopped ? 'stopped' : 'timeout'
}

/** How long one probe may take: a wedged exec counts as not signed in, so the wait's deadline and stop flag still apply. */
const probeMs = 30_000

/** Waits until sqlcmd inside the container signs in (the 2017 image has only the older tools). */
async function ready(tool, version, env, stop, timeoutMs = 300_000) {
  const name = containerOf(version)
  const signsIn = () => ['/opt/mssql-tools18/bin/sqlcmd', '/opt/mssql-tools/bin/sqlcmd'].some(sqlcmd =>
    spawnSync(tool, ['exec', '-e', 'SQLCMDPASSWORD', name, sqlcmd, '-C', '-S', 'localhost', '-U', 'sa', '-Q', 'SET NOCOUNT ON; SELECT 1;', '-b', '-o', '/dev/null'],
      { stdio: 'ignore', env: { ...env, SQLCMDPASSWORD: env.MSSQL_SA_PASSWORD }, timeout: probeMs, killSignal: 'SIGKILL' }).status === 0)
  const running = () => {
    const state = spawnSync(tool, ['inspect', '-f', '{{.State.Running}}', name], { encoding: 'utf8', timeout: probeMs, killSignal: 'SIGKILL' }).stdout?.trim()
    return state === 'false' ? false : null
  }
  const outcome = await poll({ signsIn, running, stop, timeoutMs })
  if (outcome === 'up' || outcome === 'stopped') return
  spawnSync(tool, ['logs', '--tail', '40', name], { stdio: 'inherit' })
  throw new Error(outcome === 'exited' ? `SQL Server ${version}'s container stopped before it came up.` : `SQL Server ${version} did not come up within ${timeoutMs / 1000} s.`)
}

/** Runs the checks against one version, each line prefixed with it; resolves its exit code and seconds. */
function check(version, options, env) {
  const started = performance.now()
  return new Promise(done => {
    const child = spawn('dotnet', ['run', '--no-build', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', ...testArgs(options)],
      { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const prefix = stream => {
      // Decoded as one stream, so a character split across two chunks stays whole.
      stream.setEncoding('utf8')
      let rest = ''
      stream.on('data', chunk => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()
        for (const line of lines) console.log(`[${version}] ${line}`)
      })
      stream.on('end', () => { if (rest) console.log(`[${version}] ${rest}`) })
    }
    prefix(child.stdout)
    prefix(child.stderr)
    child.on('error', error => { console.error(`[${version}] Could not start dotnet: ${error.message}`); done({ version, code: 1, seconds: 0 }) })
    child.on('close', code => done({ version, code: code ?? 1, seconds: Math.round((performance.now() - started) / 1000) }))
  })
}

/** The Linux side: start the containers, build, run each version, remove the containers. */
async function linux(options) {
  const tool = engine()
  const secret = password()
  const env = { ...process.env, MSSQL_SA_PASSWORD: secret }
  const remove = () => { for (const version of options.versions) spawnSync(tool, ['rm', '-f', containerOf(version)], { stdio: 'ignore' }) }
  remove()
  let removed = false
  const onSignal = () => { if (!options.keep && !removed) remove(); process.exit(130) }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  // A closed terminal, or wsl.exe gone on Windows, hangs the run up: the containers go then too.
  process.once('SIGHUP', onSignal)
  try {
    for (const version of options.versions) {
      say(`Starting SQL Server ${version} (${images[version]}) on 127.0.0.1:${portOf(version)} with ${tool}`)
      execFileSync(tool, runArgs(version), { stdio: ['ignore', 'ignore', 'inherit'], env })
    }
    if (options.build) {
      say('Building the Release checks')
      execFileSync('dotnet', ['build', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--nologo', '-v', 'q'], { stdio: 'inherit' })
    }
    const stop = { stopped: false }
    try { await Promise.all(options.versions.map(version => ready(tool, version, env, stop).catch(error => { stop.stopped = true; throw error }))) } finally { stop.stopped = true }
    say(`Ready: SQL Server ${options.versions.join(', ')}. Running ${options.all ? 'every live suite' : options.suites.join(', ')}`)
    const base = { ...process.env }
    delete base.MSSQL_SA_PASSWORD
    const results = []
    if (options.serial) for (const version of options.versions) results.push(await check(version, options, testEnv(base, version, secret)))
    else results.push(...await Promise.all(options.versions.map(version => check(version, options, testEnv(base, version, secret)))))
    say('Summary: ' + results.map(result => `SQL Server ${result.version} ${result.code ? `FAILED (exit ${result.code})` : 'passed'} in ${result.seconds} s`).join(', '))
    return results.some(result => result.code) ? 1 : 0
  } finally {
    if (options.keep) say(`Kept ${options.versions.map(containerOf).join(', ')}; this run's sa password is gone with it, so remove them with: ${keptHint(tool, options)}`)
    else { remove(); removed = true }
  }
}

/** The Windows side: snapshot the worktree into the WSL clone, then run this script there. */
async function windows(options, argv) {
  const { snapshot, phase } = await import('./smoke-wsl.mjs')
  const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  const root = git(['rev-parse', '--show-toplevel'])
  const distro = options.distro || process.env.VARIA_WSL_DISTRO || null
  // The checks run against the containers inside WSL, never the Windows server the variables name.
  const env = { ...process.env }
  for (const name of ['VARIA_TEST_SQL_SERVER', 'VARIA_TEST_SQL_USER', 'VARIA_TEST_SQL_PASSWORD']) delete env[name]
  const forward = argv.filter((arg, index) => !['--committed', '--distro'].includes(arg) && argv[index - 1] !== '--distro')
  // Each hold gets its own environment: acquire marks the one it is given as holding, and a second acquire on it would not wait.
  const cloneLock = await acquire('exclusive', { label: 'sql-matrix clone', env: { ...env }, dir: join(process.env.VARIA_LOCK_DIR || defaultDir(), 'wsl-clone') })
  try {
    const { sha, label } = snapshot(options.committed)
    const commonDir = resolve(root, git(['rev-parse', '--git-common-dir'])).replace(/\\/g, '/')
    const code = await phase(root, distro, env, ['fetch', commonDir, sha, label])
    if (code) return code
    const lock = await acquire('shared', { label: 'sql-matrix', env })
    try { return await phase(root, distro, env, ['exec', 'node', 'scripts/sql-matrix.mjs', '--in-wsl', ...forward]) } finally { lock.release() }
  } finally { cloneLock.release() }
}

async function main() {
  const argv = process.argv.slice(2)
  let options
  try { options = parseArgs(argv) } catch (error) {
    console.error(`${error.message}\n${usage}`)
    return 2
  }
  try {
    if (process.platform === 'win32') return await windows(options, argv)
    // Every run uses the same container names and ports, so runs on one machine (or WSL distro) go one at a time, whether
    // started there or from Windows. A run from Windows arrives marked as holding the Windows lock, which this lock of the
    // Linux side's own must not take for its own: it waits on it with that mark taken off.
    const env = { ...process.env }
    delete env.VARIA_LOCK_HELD
    const own = await acquire('exclusive', { label: 'sql-matrix containers', env, dir: join(process.env.VARIA_LOCK_DIR || defaultDir(), 'sql-matrix') })
    try {
      if (options.inWsl) return await linux(options)
      const lock = await acquire('shared', { label: 'sql-matrix', env: { ...process.env } })
      try { return await linux(options) } finally { lock.release() }
    } finally { own.release() }
  } catch (error) {
    console.error(`[sql-matrix] ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main()
