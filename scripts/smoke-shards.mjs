// Runs one CI shard of the smoke suites: `node scripts/smoke-shards.mjs <shard>/<count>`, for example 2/3. The suites are
// package.json's `test:smoke` list, so a suite added there runs locally and in exactly one shard. Every suite of the shard
// runs even after one fails, so one run reports them all.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { acquire, entryMode } from './machine-lock.mjs'

/** The smoke suites in `test:smoke` order. */
export function smokeSuites() {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return scripts['test:smoke'].match(/scripts\/[\w-]+\.mjs/g)
}

/**
 * Seconds each suite took in CI's smoke jobs (medians of five green pull request runs, 2026-12-25: Linux under xvfb with SQL
 * Server, Windows without; estimated plans and the two jobs suites less the waits taken out of them since), to balance the
 * shards on each platform; macOS uses Linux's. Every suite in `test:smoke` needs one on each platform
 * (tests/smoke-shards.test.ts); rough is fine, and each shard's summary prints the times to copy from. Windows live plans retain a 2 s weight because that platform's run has no SQL endpoint and skips them.
 */
export const suiteSeconds = {
  linux: {
    'scripts/retained-plans-smoke.mjs': 53,
    'scripts/live-plan-smoke.mjs': 27,
    'scripts/electron-smoke.mjs': 26, 'scripts/layout-smoke.mjs': 19, 'scripts/popout-smoke.mjs': 23, 'scripts/query-popout-smoke.mjs': 16,
    'scripts/connections-smoke.mjs': 87, 'scripts/theme-smoke.mjs': 9, 'scripts/palette-smoke.mjs': 13,
    'scripts/backend-smoke.mjs': 45, 'scripts/live-smoke.mjs': 27, 'scripts/chart-smoke.mjs': 32,
    'scripts/live-grid-smoke.mjs': 22, 'scripts/activity-monitor-smoke.mjs': 59, 'scripts/deadlocks-smoke.mjs': 5, 'scripts/query-store-smoke.mjs': 10, 'scripts/menus-smoke.mjs': 94,
    'scripts/explorer-smoke.mjs': 130, 'scripts/scripting-smoke.mjs': 31, 'scripts/object-actions-smoke.mjs': 59,
    'scripts/results-smoke.mjs': 146, 'scripts/grouped-results-smoke.mjs': 20, 'scripts/multi-server-query-smoke.mjs': 9, 'scripts/bigquery-results-smoke.mjs': 15, 'scripts/bigquery-explorer-smoke.mjs': 12, 'scripts/estimated-plans-smoke.mjs': 29, 'scripts/options-resize-smoke.mjs': 9, 'scripts/options-smoke.mjs': 28,
    'scripts/files-smoke.mjs': 21, 'scripts/hot-exit-smoke.mjs': 42, 'scripts/editor-smoke.mjs': 68, 'scripts/language-services-smoke.mjs': 82, 'scripts/language-diagnostics-smoke.mjs': 9,
    'scripts/table-designer-smoke.mjs': 8, 'scripts/document-frame-smoke.mjs': 9, 'scripts/ssis-smoke.mjs': 10,
    'scripts/ssis-operations-smoke.mjs': 25, 'scripts/ssis-studio-smoke.mjs': 51, 'scripts/bigquery-jobs-smoke.mjs': 39, 'scripts/agent-jobs-smoke.mjs': 34, 'scripts/agent-job-smoke.mjs': 30, 'scripts/agent-flow-smoke.mjs': 11, 'scripts/agent-flow-run-smoke.mjs': 18, 'scripts/agent-proxy-smoke.mjs': 6, 'scripts/agent-hot-exit-smoke.mjs': 6, 'scripts/updates-smoke.mjs': 19
  },
  windows: {
    'scripts/retained-plans-smoke.mjs': 24,
    'scripts/live-plan-smoke.mjs': 2,
    'scripts/electron-smoke.mjs': 29, 'scripts/layout-smoke.mjs': 37, 'scripts/popout-smoke.mjs': 25, 'scripts/query-popout-smoke.mjs': 20,
    'scripts/connections-smoke.mjs': 71, 'scripts/theme-smoke.mjs': 12, 'scripts/palette-smoke.mjs': 13,
    'scripts/backend-smoke.mjs': 48, 'scripts/live-smoke.mjs': 28, 'scripts/chart-smoke.mjs': 29,
    'scripts/live-grid-smoke.mjs': 22, 'scripts/activity-monitor-smoke.mjs': 60, 'scripts/deadlocks-smoke.mjs': 6, 'scripts/query-store-smoke.mjs': 8, 'scripts/menus-smoke.mjs': 114,
    'scripts/explorer-smoke.mjs': 106, 'scripts/scripting-smoke.mjs': 23, 'scripts/object-actions-smoke.mjs': 62,
    'scripts/results-smoke.mjs': 160, 'scripts/grouped-results-smoke.mjs': 26, 'scripts/multi-server-query-smoke.mjs': 10, 'scripts/bigquery-results-smoke.mjs': 15, 'scripts/bigquery-explorer-smoke.mjs': 13, 'scripts/estimated-plans-smoke.mjs': 13, 'scripts/options-resize-smoke.mjs': 9, 'scripts/options-smoke.mjs': 30,
    'scripts/files-smoke.mjs': 19, 'scripts/hot-exit-smoke.mjs': 52, 'scripts/editor-smoke.mjs': 64, 'scripts/language-services-smoke.mjs': 103, 'scripts/language-diagnostics-smoke.mjs': 11,
    'scripts/table-designer-smoke.mjs': 7, 'scripts/document-frame-smoke.mjs': 9, 'scripts/ssis-smoke.mjs': 11,
    'scripts/ssis-operations-smoke.mjs': 29, 'scripts/ssis-studio-smoke.mjs': 66, 'scripts/bigquery-jobs-smoke.mjs': 42, 'scripts/agent-jobs-smoke.mjs': 34, 'scripts/agent-job-smoke.mjs': 40, 'scripts/agent-flow-smoke.mjs': 14, 'scripts/agent-flow-run-smoke.mjs': 18, 'scripts/agent-proxy-smoke.mjs': 7, 'scripts/agent-hot-exit-smoke.mjs': 8, 'scripts/updates-smoke.mjs': 19
  }
}

/**
 * The most one CI shard's suites may take on either platform, so a slow new suite fails tests/ci-workflow.test.ts instead of
 * quietly lengthening every run: speed it up, or add a shard to ci.yml's matrix (and its command). A fourth shard takes a
 * runner from every other run, and waiting for runners costs more than the two minutes it saves (docs/ci.md).
 */
export const shardBudgetSeconds = 540

/** This machine's weights: Windows's on Windows, Linux's elsewhere. */
export const platformSeconds = (platform = process.platform) => suiteSeconds[platform === 'win32' ? 'windows' : 'linux']

/**
 * The most one suite may run before the shard kills it: four times its weight, at least five minutes. A hung suite used to run
 * to the job's 25 minute timeout and take every later suite in its shard with it (seven Linux runs on 2026-11-08). The
 * fixture's bounded app.close() catches most hangs first; this is the backstop for a suite stuck anywhere else.
 */
export const suiteLimitSeconds = (suite, platform = process.platform) => Math.max(300, 4 * (platformSeconds(platform)[suite] ?? 75))

/**
 * Every process under `root` (POSIX), read from ps: Playwright starts Electron with `detached`, so the app leads its own
 * process group, beyond the reach of a kill of the suite's group.
 */
function descendants(root) {
  let table
  try { table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }) } catch { return [] }
  const children = new Map()
  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid > 0 && ppid > 0) children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const found = [], queue = [root]
  while (queue.length) for (const pid of children.get(queue.shift()) ?? []) { found.push(pid); queue.push(pid) }
  return found
}

/** SIGKILL for each pid and the group it leads, if it leads one (a group's id is its leader's pid, never reused while it lives). */
function killAll(pids) {
  for (const pid of pids) for (const target of [-pid, pid]) { try { process.kill(target, 'SIGKILL') } catch { /* Already gone, or leads no group. */ } }
}

/**
 * Runs one suite, killing its whole process tree if it runs past `limitMs` or `signal` aborts. Killing only the suite's
 * node process (what spawnSync's timeout did) left its Electron app and backend running beside the shard's later suites,
 * holding the clipboard on Windows and SQL sessions on Linux: on Windows Electron runs under cmd.exe, a grandchild, and the
 * fixture kills it only from its exit handler, which SIGKILL skips. Windows: taskkill /T /F on the suite's tree. POSIX: the
 * suite leads its own process group, which gets SIGINT first, since Playwright's SIGINT handler closes the app and then
 * exits, and its exit handler kills the app's own group (its SIGTERM handler only starts a close, which a wedged main never
 * finishes). After `graceMs`, or once the suite has gone, every process the suite started, read before the SIGINT and again
 * then, gets SIGKILL with any group it leads, and so does the suite's group.
 */
export async function runSuite(suite, limitMs, { graceMs = 5000, stdio = 'inherit', args = [], signal, env = process.env } = {}) {
  const childEnv = { ...env }, mode = entryMode(suite)
  const interrupted = () => ({ status: null, signal: null, timedOut: false, interrupted: true })
  let lease
  try {
    if (signal?.aborted) return interrupted()
    // Queue time belongs to the machine lock, not the suite's execution budget. The child inherits only this lease.
    if (mode) lease = await acquire(mode, { env: childEnv, label: suite, signal })
    if (signal?.aborted) return interrupted()
    return await new Promise(resolve => {
      const posix = process.platform !== 'win32'
      const child = spawn(process.execPath, [suite, ...args], { stdio, detached: posix, env: childEnv })
      let timedOut = false, interrupted = false, stopping = false, grace, seen = []
      const finish = () => killAll([...new Set([child.pid, ...seen])])
      const stop = () => {
        if (stopping || child.exitCode !== null || child.signalCode !== null) return
        stopping = true
        if (!posix) {
          try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* Already gone. */ }
          return
        }
        seen = descendants(child.pid)
        try { process.kill(-child.pid, 'SIGINT') } catch { /* Already gone. */ }
        grace = setTimeout(() => { seen = [...seen, ...descendants(child.pid)]; finish() }, graceMs)
      }
      const timer = setTimeout(() => { timedOut = true; stop() }, limitMs)
      const abort = () => { interrupted = true; stop() }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      const settle = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
      child.once('error', error => { settle(); resolve({ status: null, signal: null, timedOut, interrupted, error }) })
      child.once('exit', (status, exitSignal) => {
        settle()
        // The suite has gone; on POSIX whatever it started, reparented now, still gets the SIGKILL.
        if (posix && stopping) { clearTimeout(grace); finish() }
        resolve({ status, signal: exitSignal, timedOut, interrupted })
      })
    })
  } catch (error) {
    return signal?.aborted ? interrupted() : { status: null, signal: null, timedOut: false, interrupted: false, error }
  } finally { lease?.release() }
}

/** Why a shard that requires live SQL cannot run with `env`, or null when valid (or not required). */
export function liveSqlConfigProblem(env = process.env) {
  if (env.VARIA_REQUIRE_LIVE_SQL !== '1') return null
  if (!env.VARIA_TEST_SQL_SERVER?.trim()) return 'VARIA_REQUIRE_LIVE_SQL=1 requires VARIA_TEST_SQL_SERVER to be set so live smoke slices cannot silently skip.'
  if (env.VARIA_TEST_SQL_USER?.trim() && !env.VARIA_TEST_SQL_PASSWORD?.trim()) return 'VARIA_REQUIRE_LIVE_SQL=1 with VARIA_TEST_SQL_USER requires VARIA_TEST_SQL_PASSWORD to be set.'
  return null
}

/** Splits `suites` into `count` shards of similar time (longest first, each to the lightest shard), each in suite order. */
export function shardSuites(suites, count, seconds = platformSeconds()) {
  const shards = Array.from({ length: count }, () => ({ total: 0, suites: new Set() }))
  const order = suites.map((suite, index) => ({ suite, index, weight: seconds[suite] ?? 30 })).sort((a, b) => b.weight - a.weight || a.index - b.index)
  for (const { suite, weight } of order) {
    const lightest = shards.reduce((best, shard) => shard.total < best.total ? shard : best)
    lightest.total += weight
    lightest.suites.add(suite)
  }
  return shards.map(shard => suites.filter(suite => shard.suites.has(suite)))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv[2] === '--has-suite') {
    const suite = process.argv[3] ?? '', match = /^(\d+)\/(\d+)$/.exec(process.argv[4] ?? '')
    const shard = Number(match?.[1]), count = Number(match?.[2])
    if (!suite || !match || shard < 1 || shard > count) {
      console.error('Usage: node scripts/smoke-shards.mjs --has-suite <suite> <shard>/<count>')
      process.exit(2)
    }
    const suites = shardSuites(smokeSuites(), count)[shard - 1]
    process.exit(suites.includes(suite) ? 0 : 1)
  }
  let suites, label
  if (process.argv[2] === '--suites') {
    const requested = process.argv.slice(3), known = new Set(smokeSuites())
    const unknown = requested.filter(suite => !known.has(suite))
    if (!requested.length || unknown.length) {
      console.error(unknown.length ? `Unknown smoke suite(s): ${unknown.join(', ')}` : 'Usage: node scripts/smoke-shards.mjs --suites <suite>...')
      process.exit(2)
    }
    suites = requested
    label = `Smoke suites (${suites.length})`
  } else {
    const match = /^(\d+)\/(\d+)$/.exec(process.argv[2] ?? '')
    const shard = Number(match?.[1]), count = Number(match?.[2])
    if (!match || shard < 1 || shard > count) {
      console.error('Usage: node scripts/smoke-shards.mjs <shard>/<count>, for example 2/3')
      process.exit(2)
    }
    suites = shardSuites(smokeSuites(), count)[shard - 1]
    label = `Smoke shard ${shard}/${count}`
  }
  const sqlProblem = liveSqlConfigProblem(process.env)
  if (sqlProblem) {
    console.error(sqlProblem)
    process.exit(1)
  }
  const results = []
  console.log(`${label}: ${suites.join(', ')}`)
  // A suite leads its own process group on POSIX, out of the terminal's reach, so Ctrl+C or a SIGTERM stops it here, tree and
  // all, before the shard ends.
  const interrupt = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => interrupt.abort())
  for (const suite of suites) {
    if (interrupt.signal.aborted) break
    const started = Date.now()
    if (process.env.GITHUB_ACTIONS) console.log(`::group::${suite}`)
    const limit = suiteLimitSeconds(suite)
    const { status, signal, timedOut } = await runSuite(suite, limit * 1000, { signal: interrupt.signal })
    if (process.env.GITHUB_ACTIONS) console.log('::endgroup::')
    results.push({ suite, ok: status === 0, seconds: Math.round((Date.now() - started) / 1000), code: timedOut ? `timed out at ${limit} s` : signal ?? status })
    if (timedOut) console.error(`${suite} ran past its ${limit} s limit and was killed; the shard's later suites still run.`)
    else if (status !== 0) console.error(`${suite} failed (${signal ?? `exit ${status}`}).`)
  }
  console.log(results.map(({ suite, ok, seconds, code }) => `${ok ? 'passed' : `FAILED (${code})`} ${String(seconds).padStart(4)} s  ${suite}`).join('\n'))
  if (interrupt.signal.aborted) {
    console.error('Interrupted: the running suite was stopped with its app, and the shard\'s later suites did not run.')
    process.exit(130)
  }
  if (results.some(result => !result.ok)) process.exitCode = 1
}
