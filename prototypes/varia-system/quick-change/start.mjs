// Builds and starts the proof. ANSWER.md says how to use it.
//   node start.mjs build            the three programs, as machine code
//   node start.mjs cases            what must be true at any speed
//   node start.mjs series           20 changes in a row, and what they are compared with
//   node start.mjs pause [n] [min]  one change after a pause of so many minutes, n times
//   node start.mjs prepare          before a restart of the PC
//   node start.mjs after-restart    right after it
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, freemem, uptime } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const folder = dirname(fileURLToPath(import.meta.url)), repository = resolve(folder, '../../..')
const system = { win32: 'win', linux: 'linux', darwin: 'osx' }[process.platform]
const test = join(folder, `test/bin/Release/net11.0/${system}-${process.arch}/publish/Varia.Proof.QuickTest.dll`)
const results = process.env.VARIA_PROOF_OUT || join(repository, 'artifacts', 'quick-change')
const kept = join(repository, 'artifacts', 'quick-change-restart')

const dotnet = args => execFileSync('dotnet', args, { cwd: folder, stdio: 'inherit' })
const build = () => dotnet(['publish', 'quick-change.slnx', '-c', 'Release', '-v', 'quiet', '-nologo'])

/** What else the computer does: the share of all its cores that was busy for some seconds, and its free memory. */
async function load() {
  const sum = () => cpus().reduce(([busy, all], { times: { idle, user, sys, nice, irq } }) => [busy + user + sys + nice + irq, all + user + sys + nice + irq + idle], [0, 0])
  const before = sum()
  await delay(3000)
  const after = sum()
  return { busyPercent: Math.round((after[0] - before[0]) / (after[1] - before[1]) * 100), freeGigabytes: Math.round(freemem() / 2 ** 30) }
}

/** Times something. Only the process that has the machine lock gets here. */
async function timed(args, about = {}) {
  mkdirSync(results, { recursive: true })
  const at = new Date(), file = join(results, `${args[0]}-${at.toISOString().replaceAll(/[:.]/g, '-')}.json`), own = `${file}.part`
  const before = await load()
  dotnet([test, ...args, own])
  const after = await load()
  const result = { at: at.toISOString(), processor: cpus()[0].model.trim(), cores: cpus().length, before, after, ...about, times: JSON.parse(readFileSync(own, 'utf8')) }
  rmSync(own)
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`Busy before ${before.busyPercent} %, after ${after.busyPercent} % of all cores. Free memory ${after.freeGigabytes} GB. Written to ${relative(repository, file).replaceAll('\\', '/')}`)
}

/** The same script again, alone on this computer as far as the other sessions take the lock. In CI the lock does nothing. */
function alone(...args) {
  const { status } = spawnSync(process.execPath, [join(repository, 'scripts/machine-lock.mjs'), 'exclusive', process.execPath, fileURLToPath(import.meta.url), 'has-the-lock', ...args], { stdio: 'inherit', cwd: folder })
  if (status !== 0) process.exit(status ?? 1)
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'build') build()
else if (mode === 'cases') dotnet([test, 'cases'])
else if (mode === 'series') {
  // Quick if nothing changed, and --by-hand leaves out the command that builds. Not under the lock.
  build()
  alone('series')
} else if (mode === 'pause') {
  const [count, minutes] = [Number(rest[0] ?? 5), Number(rest[1] ?? 10)]
  const session = join(results, 'pause-session')
  build()
  dotnet([test, 'prepare', session])
  for (let at = 0; at < count; at++) {
    const begin = Date.now()
    await delay(minutes * 60_000)
    alone('pause', session, String(begin))
  }
  rmSync(session, { recursive: true, force: true })
} else if (mode === 'prepare') {
  build()
  rmSync(kept, { recursive: true, force: true })
  dotnet([test, 'prepare', kept])
  writeFileSync(join(kept, 'prepared.json'), JSON.stringify({ at: Date.now() }))
  console.log('\nPrepared. Now restart the PC (Restart, not Shut down), sign in, and run at once:\n  node prototypes/varia-system/quick-change/start.mjs after-restart')
} else if (mode === 'after-restart') {
  // It builds nothing: that would read the very files whose first reading is to be timed.
  const note = join(kept, 'prepared.json')
  if (!existsSync(note) || !existsSync(test)) stop('Nothing is prepared. Run this first, and then restart the PC:\n  node prototypes/varia-system/quick-change/start.mjs prepare')
  const { at, used } = JSON.parse(readFileSync(note, 'utf8'))
  if (Date.now() - uptime() * 1000 < at) stop('The PC was not restarted since it was prepared.')
  if (used) stop('This was already run after the restart, so it would not be the first run. Prepare and restart once more.')
  writeFileSync(note, JSON.stringify({ at, used: true }))
  alone('after-restart')
} else if (mode === 'has-the-lock') {
  if (rest[0] === 'series') await timed(['series'])
  else if (rest[0] === 'pause') await timed(['again', rest[1], '1'], { case: 'after a pause', minutes: Math.round((Date.now() - Number(rest[2])) / 6000) / 10 })
  // The first of the five is the one that counts. The others show how fast it is once the files were read.
  else await timed(['again', kept, '5'], { case: 'after a restart', minutesSinceStart: Math.round(uptime() / 6) / 10 })
} else stop('Say build, cases, series, pause, prepare or after-restart.')

function stop(why) {
  console.error(why)
  process.exit(2)
}
