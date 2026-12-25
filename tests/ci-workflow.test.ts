import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { pullWithRetry } from '../scripts/ci-docker.mjs'
// @ts-expect-error The workflow entry point is plain JavaScript.
import { smokeJobs } from '../scripts/ci-result.mjs'
import { shardBudgetSeconds, shardSuites, smokeSuites, suiteSeconds } from '../scripts/smoke-shards.mjs'

// CI's own contract (docs/ci.md, Layout): validation jobs start together after scope detection, so one run reports every suite it reaches, the
// smoke suites run in shards that cover test:smoke exactly and stay within their time budget, and every pull request runs
// Linux and Windows (main pushes add macOS) in few enough jobs that two runs fit GitHub's concurrency for a public repository. The workflow is plain
// YAML in a fixed layout, so its jobs and steps are read by indentation.

interface Step { name: string; id?: string; if?: string; run: string; timeout?: number }
interface Job { name?: string; if?: string; needs?: string; runsOn?: string; timeout?: number; matrix: Map<string, string>; steps: Step[] }
function jobs(path: string): Map<string, Job> {
  const lines = readFileSync(path, 'utf8').split('\n'), found = new Map<string, Job>()
  let inJobs = false, job: Job | undefined, step: Step | undefined, block: 'run' | undefined
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) { inJobs = true; continue }
    if (!inJobs) continue
    const jobName = /^ {2}([\w-]+):\s*$/.exec(line)
    if (jobName) { job = { matrix: new Map(), steps: [] }; found.set(jobName[1], job); step = undefined; block = undefined; continue }
    if (!job) continue
    const own = /^ {4}(name|if|needs|runs-on|timeout-minutes): (.*)$/.exec(line)
    if (own) {
      const [, key, value] = own
      if (key === 'name') job.name = value
      else if (key === 'if') job.if = value
      else if (key === 'needs') job.needs = value
      else if (key === 'runs-on') job.runsOn = value
      else job.timeout = Number(value)
      continue
    }
    // An axis is a plain list, or a choice by scope whose last alternative is the whole list.
    const axis = /^ {8}(\w+): (?:\[(.*)\]|\$\{\{ fromJSON\(.* \|\| '\[(.*)\]'\) \}\})\s*$/.exec(line)
    if (axis && !step) { job.matrix.set(axis[1], axis[2] ?? axis[3]); continue }
    const item = /^ {6}- (.*)$/.exec(line)
    if (item) { step = { name: '', run: '' }; job.steps.push(step); block = undefined }
    const field = /^ {6}(?:- | {2})(name|id|if|run|uses|timeout-minutes): ?(.*)$/.exec(line)
    if (step && field) {
      block = undefined
      const [, key, value] = field
      if (key === 'run') { if (value === '|') block = 'run'; else step.run = value }
      else if (key === 'timeout-minutes') step.timeout = Number(value)
      else if (key === 'name' || key === 'id' || key === 'if') step[key] = value
      continue
    }
    if (step && block === 'run' && /^ {10}/.test(line)) step.run += line.trim() + '\n'
  }
  return found
}
const smoke = (step: Step) => !step.run.includes('--has-suite') && /test:smoke|-smoke\.mjs|smoke-shards\.mjs/.test(step.run)
const bench = (step: Step) => /npm run bench|check-bench/.test(step.run)
const runAlways = "needs.scope.outputs.mode == 'full'"
const matrixSize = (job: Job) => [...job.matrix.values()].reduce((product, axis) => product * axis.split(',').length, 1)
const liveGroups = Number(/CiGroups = (\d+);/.exec(readFileSync('backend/Varia.Backend.Tests/LiveGroups.cs', 'utf8'))?.[1])

describe('CI workflow', () => {
  const workflow = jobs('.github/workflows/ci.yml')
  const own = [...workflow].filter(([name]) => !['scope', 'docs', 'result', 'regressions'].includes(name))
  it('starts validation jobs together after scope detection, with the smoke suites and the benchmarks in jobs of their own', () => {
    for (const [name, job] of own) expect(job.needs, name).toBe('scope')
    for (const [name, job] of own) {
      const kinds = new Set(job.steps.flatMap(step => smoke(step) ? ['smoke'] : bench(step) ? ['bench'] : []))
      expect(kinds.size, name).toBeLessThanOrEqual(1)
    }
    expect(own.filter(([, job]) => job.steps.some(smoke)).map(([name]) => name)).toEqual(['smoke-linux', 'smoke-windows'])
    expect(own.filter(([, job]) => job.steps.some(bench)).map(([name]) => name)).toEqual(['bench-linux'])
    const benchRun = workflow.get('bench-linux')!.steps.find(step => step.run.includes('check-bench.mjs --enforce'))!.run
    expect(benchRun).toContain('xvfb-run -a -s "-screen 0 1600x1000x24" npm run bench:startup')
    expect(benchRun.indexOf('npm run bench:startup')).toBeLessThan(benchRun.indexOf('check-bench.mjs --enforce'))
    // The checks run on every platform; the live checks in LiveGroups' groups, and the live vitest suites and the Kerberos
    // check after the first group on Linux, whichever fails.
    expect(workflow.get('check')!.matrix.get('os')).toBe('ubuntu-24.04, windows-latest, macos-latest')
    expect(workflow.get('check')!.steps.find(step => step.run.trim() === 'npm run check')?.id).toBe('check')
    const live = workflow.get('live')!
    expect(live.matrix.get('slot')!.split(', ').map(Number)).toEqual([1, 2])
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toContain("\n        slot: ${{ fromJSON(needs.scope.outputs.dotnet == 'false' && '[1]' || '[1, 2]') }}\n")
    const liveTest = live.steps.find(step => step.id === 'test')!
    expect(liveTest.run).toContain(`--live-group 1/${liveGroups}`)
    expect(liveTest.run).toContain(`ci-live-pair.mjs 2/${liveGroups}@1433 3/${liveGroups}@1434`)
    for (const suite of ['tests/*-live.test.ts', 'kerberos-live']) expect(live.steps.find(step => step.run.includes(suite))?.if).toBe('matrix.slot == 1 && (success() || failure())')
    // BigQuery's emulator checks ride in live slot 1, with no job of their own, against the emulator pinned by digest.
    const emulator = live.steps.find(step => step.run.includes('--bigquery-emulator-live'))!
    expect(emulator.if?.startsWith("matrix.slot == 1 && needs.scope.outputs.dotnet != 'false' && (success() || failure())")).toBe(true)
    expect(live.steps.some(step => step.run.includes('node scripts/ci-docker.mjs start-bigquery --detach'))).toBe(true)
    // A change the .NET checks cannot see leaves out only them: the live vitest suites and Kerberos above still run, and so
    // does every job except smoke when it cannot see the change either (scripts/ci-scope.mjs).
    expect(liveTest.if).toBe("needs.scope.outputs.dotnet != 'false'")
    expect(live.steps.find(step => step.run.includes('--sql-language-live'))?.if).toContain("needs.scope.outputs.dotnet != 'false'")
    expect(emulator.run).toContain('node scripts/ci-docker.mjs wait-bigquery')
    const dockerScript = readFileSync('scripts/ci-docker.mjs', 'utf8')
    expect(dockerScript).toMatch(/ghcr\.io\/goccy\/bigquery-emulator@sha256:[\da-f]{64}/)
    expect(dockerScript).toContain("'-p', '9060:9060'")
    expect(dockerScript).toContain("'--project=varia-emulator', '--dataset=varia_fixture'")
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toContain('          VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT: http://localhost:9060\n        run: |\n          node scripts/ci-docker.mjs wait-bigquery')
    // And the Connect dialog's BigQuery phase (connections-smoke.mjs) runs against the same emulator in the Linux smoke shard that owns it.
    const linux = workflow.get('smoke-linux')!.steps, start = linux.findIndex(step => step.id === 'bigquery'), shards = linux.findIndex(step => step.run.includes('smoke-shards.mjs ${{ matrix.shard }}'))
    expect(linux[start]?.run).toContain('smoke-shards.mjs --has-suite scripts/connections-smoke.mjs')
    expect(linux[start]?.run).toContain('node scripts/ci-docker.mjs start-bigquery --detach')
    expect(start).toBeGreaterThan(-1)
    expect(start).toBeLessThan(shards)
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toContain('          VARIA_TEST_BIGQUERY_ENDPOINT: http://localhost:9050\n        run: xvfb-run -a -s "-screen 0 1600x1000x24" node scripts/smoke-shards.mjs')
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).not.toContain('VARIA_TEST_BIGQUERY_PROJECT')
  })
  it('keeps triggers unfiltered, validates docs without installing runtimes, and always aggregates every job', () => {
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8')
    expect(yaml.slice(0, yaml.indexOf('\nconcurrency:'))).not.toMatch(/paths:|paths-ignore:/)
    const scope = workflow.get('scope')!, docs = workflow.get('docs')!, result = workflow.get('result')!
    expect(yaml).toContain("fetch-depth: ${{ github.event_name == 'pull_request' && '0' || '1' }}")
    expect(scope.steps.some(step => step.run === 'node scripts/ci-scope.mjs')).toBe(true)
    for (const name of ['scope', 'result']) {
      const job = yaml.slice(yaml.indexOf(`\n  ${name}:`)).split(/\n {2}[\w-]+:/)[1]
      expect(job, name).not.toContain('actions/setup-node')
      expect(job, name).toContain(`sparse-checkout: scripts/ci-${name}.mjs`)
    }
    expect(yaml).toContain('options: [none, docs, dialogs, results, tail, all, activity]')
    expect(docs.needs).toBe('scope')
    expect(docs.if).toBe("needs.scope.outputs.mode == 'docs'")
    // Vitest splits the files among the shards, so the matrix must run every shard its command counts, or tests go missing.
    const shards = docs.matrix.get('shard')!.split(', ').map(Number)
    expect(shards).toEqual([1, 2, 3])
    expect(docs.name).toBe(`Documentation checks (\${{ matrix.shard }}/${shards.length})`)
    expect(docs.steps.map(step => step.run).filter(Boolean)).toEqual(['npm ci --ignore-scripts --no-audit --no-fund', `npx vitest run --exclude tests/backend-sidecar.test.ts --exclude 'tests/*-live.test.ts' --shard \${{ matrix.shard }}/${shards.length}`])
    expect(result.if).toBe('always()')
    expect(result.needs).toBe('[scope, docs, check, live, smoke-linux, smoke-windows, bench-linux, regressions]')
    expect(result.steps.some(step => step.run === 'node scripts/ci-result.mjs')).toBe(true)
    expect(workflow.get('regressions')!.if).toBe("needs.scope.outputs.mode == 'regressions'")
    expect(workflow.get('regressions')!.needs).toBe('scope')
  })
  it('gives every manual run a separate result name, independent of the selected suite', () => {
    expect(workflow.get('result')!.name).toBe("${{ github.event_name == 'workflow_dispatch' && 'Manual CI result' || 'CI result' }}")
    // Skipping a same-named job can still satisfy a required check: run the aggregator under a distinct name instead.
    expect(workflow.get('result')!.if).toBe('always()')
  })
  it('runs every smoke suite in exactly one shard, and later Linux suites after a shard failure too', () => {
    for (const name of ['smoke-linux', 'smoke-windows']) {
      const job = workflow.get(name)!, shards = job.matrix.get('shard')!.split(',').map(Number)
      const command = job.steps.map(step => /smoke-shards\.mjs \$\{\{ matrix\.shard \}\}\/(\d+)/.exec(step.run)).find(Boolean)
      expect(Number(command?.[1]), name).toBe(shards.length)
      expect(shards, name).toEqual(shards.map((_, index) => index + 1))
      const seconds = suiteSeconds[name === 'smoke-windows' ? 'windows' : 'linux']
      expect(shardSuites(smokeSuites(), shards.length, seconds).flat().sort(), name).toEqual([...smokeSuites()].sort())
      // A slow new suite fails here rather than lengthening every run: speed it up, or add a shard.
      for (const shard of shardSuites(smokeSuites(), shards.length, seconds)) expect(shard.reduce((sum, suite) => sum + seconds[suite], 0), name).toBeLessThanOrEqual(shardBudgetSeconds)
      expect(job.steps.find(step => step.run.trim() === 'npm run build:smoke')?.id, name).toBe('build')
    }
    const linux = workflow.get('smoke-linux')!.steps, first = linux.findIndex(smoke)
    expect(linux.find(step => step.name.startsWith('Prepare the Electron sandbox'))?.id).toBe('display')
    const later = linux.slice(first + 1).filter(smoke)
    expect(later.length).toBeGreaterThan(0)
    for (const step of later) expect(step.if, step.name).toMatch(/\(success\(\) \|\| failure\(\)\) && steps\.build\.outcome == 'success' && steps\.display\.outcome == 'success'/)
  })
  it('runs the .NET analyzers in the Checks only', () => {
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8')
    for (const [name, lines] of yaml.slice(yaml.indexOf('\njobs:')).split(/\n {2}(?=[a-z][\w-]*:\n)/).slice(1).map(job => [job.slice(0, job.indexOf(':')), job] as const)) {
      if (!/build:smoke|dotnet build/.test(lines)) continue
      expect(lines.includes("\n      RunAnalyzers: 'false'\n"), name).toBe(true)
    }
    expect(yaml.slice(yaml.indexOf('\n  check:\n'), yaml.indexOf('\n  live:\n'))).not.toContain('RunAnalyzers')
  })
  it("leaves every job room for its timed steps, so a step's own limit is the one that ends it", () => {
    for (const [name, job] of own) {
      const steps = job.steps.reduce((total, step) => total + (step.timeout ?? 0), 0)
      expect(steps, name).toBeGreaterThan(0)
      expect(job.timeout, name).toBeGreaterThan(steps)
    }
  })
  it('checks bundled SQL language widgets against SQL Server with SQL Login once on Linux', () => {
    const linux = workflow.get('smoke-linux')!, step = linux.steps.find(step => step.run.includes('language-services-live-smoke.mjs'))
    expect(step?.if).toBe("matrix.shard == 3 && (success() || failure()) && steps.build.outcome == 'success' && steps.display.outcome == 'success'")
    expect(step?.run).toContain('xvfb-run -a')
    expect(step?.timeout).toBe(5)
    expect(workflow.get('smoke-windows')!.steps.some(step => step.run.includes('language-services-live-smoke.mjs'))).toBe(false)
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8'), job = yaml.slice(yaml.indexOf('  smoke-linux:'), yaml.indexOf('  smoke-windows:'))
    expect(job).toContain('node scripts/ci-docker.mjs start-sql --name varia-sql --port 1433 --agent')
    expect(readFileSync('scripts/ci-docker.mjs', 'utf8')).toContain('mcr.microsoft.com/mssql/server:2022-latest')
    expect(job).toContain('VARIA_TEST_SQL_USER: sa')
  })
  it('runs SQL Server Agent in the live and Linux smoke containers, requires it in live, and requires live SQL in Linux smoke', () => {
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8'), slice = (from: string, to: string) => yaml.slice(yaml.indexOf(`  ${from}:`), yaml.indexOf(`  ${to}:`))
    for (const job of [slice('live', 'smoke-linux'), slice('smoke-linux', 'smoke-windows')]) expect(job).toContain('--agent')
    expect(slice('bench-linux', 'regressions')).not.toContain('--agent')
    expect(slice('live', 'smoke-linux')).toContain("VARIA_TEST_SQL_AGENT: '1'")
    expect(slice('smoke-linux', 'smoke-windows')).toContain("VARIA_REQUIRE_LIVE_SQL: '1'")
    expect(slice('smoke-windows', 'bench-linux')).not.toContain('VARIA_REQUIRE_LIVE_SQL')
    expect(readFileSync('.claude/hooks/session-start.sh', 'utf8')).toMatch(/-e MSSQL_AGENT_ENABLED=true[\s\S]*export VARIA_TEST_SQL_AGENT=1/)
    // sql-matrix.yml runs weekly on main and by hand (never on PRs), with SQL Server Agent enabled and required.
    const matrix = readFileSync('.github/workflows/sql-matrix.yml', 'utf8'), matrixOn = matrix.slice(matrix.indexOf('\non:'), matrix.indexOf('\npermissions:'))
    expect(matrixOn).not.toContain('pull_request:')
    expect(matrixOn).toMatch(/\n {2}schedule:\n {4}- cron: '[^']+'\n {2}workflow_dispatch:/)
    expect(matrix).toContain("MSSQL_AGENT_ENABLED: 'true'")
    expect(matrix).toContain("VARIA_TEST_SQL_AGENT: '1'")
  })
  it('runs Linux and Windows on every code-changing pull request, drafts included, and macOS on main, in at most 12 validation jobs', () => {
    expect([...workflow.values()].map(job => job.if ?? '').filter(condition => /draft/.test(condition))).toEqual([])
    // Smoke sits out only a change that cannot reach it (scripts/ci-scope.mjs).
    for (const [name, job] of own) expect(job.if, name).toBe(smokeJobs.includes(name) ? runAlways + " && needs.scope.outputs.smoke != 'false'" : runAlways)
    const pullRequest = own
    const platforms = new Set(pullRequest.flatMap(([, job]) => job.runsOn === '${{ matrix.os }}' ? job.matrix.get('os')!.split(', ') : [job.runsOn!]))
    expect([...platforms].sort()).toEqual(['macos-latest', 'ubuntu-24.04', 'windows-latest'])
    // Only a pull request leaves macOS out. The main push runs it, and the release gate needs that run's CI result.
    const excludes = [...readFileSync('.github/workflows/ci.yml', 'utf8').matchAll(/\n {8}exclude:\n((?: {10}.*\n)+)/g)].map(match => match[1])
    expect(excludes).toEqual(["          - os: ${{ github.event_name == 'pull_request' && 'macos-latest' || 'none' }}\n"])
    // Three smoke shards per platform and two live jobs (groups 2/3 & 3/3 side by side) stay well below GitHub's 20-job cap.
    expect(pullRequest.reduce((sum, [, job]) => sum + matrixSize(job), 0)).toBeLessThanOrEqual(12)
    // Linux repeats at 1024x768 only on main: the Windows shards run those suites at that size on every pull request.
    for (const step of workflow.get('smoke-linux')!.steps.filter(step => /1024x768x24/.test(step.run))) expect(step.if, step.name).toMatch(/github\.event_name == 'push'/)
  })
  it('cancels superseded PR and full main runs, preserves manual runs, and keeps desktop benchmarks daily', () => {
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8')
    expect(yaml).toContain("group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' || github.event_name == 'push') && github.ref || github.run_id }}")
    expect(yaml).toMatch(/\n {2}cancel-in-progress: true\n/)
    const desktop = readFileSync('.github/workflows/bench-desktop.yml', 'utf8'), on = desktop.slice(desktop.indexOf('\non:'), desktop.indexOf('\nconcurrency:'))
    expect(on).toMatch(/\n {2}schedule:\n {4}- cron: '[^']+'\n {2}workflow_dispatch:\n?$/)
    expect(desktop).toContain('os: [windows-latest, macos-latest]')
    // The daily run reports nothing if it loses a benchmark, or if its job's limit ends it before a step's own.
    for (const [name, job] of jobs('.github/workflows/bench-desktop.yml')) {
      const steps = job.steps.reduce((total, step) => total + (step.timeout ?? 0), 0)
      expect(steps, name).toBeGreaterThan(0)
      expect(job.timeout, name).toBeGreaterThan(steps)
      expect(job.steps.find(step => step.run.trim() === 'npm run build:smoke')?.id, name).toBe('build')
      for (const command of ['npm run bench', 'npm run bench:e2e', 'npm run bench:grid', 'scripts/check-bench.mjs']) expect(job.steps.some(step => step.run.includes(command)), command).toBe(true)
    }
  })
  // npm audit ran nowhere in CI, so dompurify and undici sat on critical and high advisories with fixes available (#267).
  // Then it ran as a step of Check (ubuntu), where an endpoint outage or an unrelated new advisory failed every pull request (#310).
  // NuGet audit warnings had the same problem under TreatWarningsAsErrors, so Directory.Build.props keeps NU1900-NU1904 as warnings
  // and audit.yml enforces high/critical advisories for both npm and NuGet.
  it('audits npm and NuGet dependencies in a workflow of its own: where dependencies change and daily, never in a CI job', () => {
    for (const [name, job] of workflow) expect(job.steps.filter(step => /\bnpm audit\b|audit(?:-nuget)?\.mjs/.test(step.run)), name).toEqual([])
    const check = workflow.get('check')!
    const at = (pattern: RegExp) => check.steps.findIndex(step => pattern.test(step.run))
    expect(at(/^npm ci\b/)).toBeLessThan(at(/\bnpm run check\b/))
    expect(check.steps[at(/\bnpm run check\b/)].if).toBeUndefined()

    const yaml = readFileSync('.github/workflows/audit.yml', 'utf8'), on = yaml.slice(yaml.indexOf('\non:'), yaml.indexOf('\nconcurrency:'))
    const paths = "[package.json, package-lock.json, scripts/audit.mjs, scripts/audit-nuget.mjs, 'backend/**/*.csproj', 'backend/**/packages.lock.json', backend/Directory.Build.props, global.json, .github/workflows/audit.yml]"
    // A pull request or main push that leaves dependencies alone starts nothing; the daily run reports advisories published since.
    expect(on).toBe(`\non:\n  pull_request:\n    types: [opened, synchronize, reopened]\n    paths: ${paths}\n  push:\n    branches: [main]\n    paths: ${paths}\n  schedule:\n    - cron: '43 6 * * *'\n  workflow_dispatch:\n`)
    expect(yaml).toContain("group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' || github.event_name == 'push') && github.ref || github.run_id }}")
    expect(yaml).toMatch(/\n {2}cancel-in-progress: true\n/)
    const audit = jobs('.github/workflows/audit.yml')
    expect([...audit.keys()]).toEqual(['audit'])
    const job = audit.get('audit')!
    expect(job.runsOn).toBe('ubuntu-24.04')
    // Both scripts separate an endpoint outage from an advisory (tests/audit.test.ts).
    expect(job.steps.map(step => step.run).filter(Boolean)).toEqual(['node scripts/audit.mjs', 'node scripts/audit-nuget.mjs'])
    expect(job.steps.find(step => step.run === 'node scripts/audit-nuget.mjs')?.if).toBe('success() || failure()')
    const stepTimeouts = job.steps.reduce((total, step) => total + (step.timeout ?? 0), 0)
    expect(stepTimeouts).toBeGreaterThan(0)
    expect(job.timeout).toBeGreaterThan(stepTimeouts)
    expect(readFileSync('scripts/audit.mjs', 'utf8')).toContain("'npm audit --package-lock-only --json --audit-level=high'")
    expect(readFileSync('backend/Directory.Build.props', 'utf8')).toContain('<WarningsNotAsErrors>$(WarningsNotAsErrors);NU1900;NU1901;NU1902;NU1903;NU1904</WarningsNotAsErrors>')
    for (const csproj of ['backend/Varia.Backend/Varia.Backend.csproj', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', 'backend/Varia.Updater/Varia.Updater.csproj']) {
      expect(readFileSync(csproj, 'utf8'), csproj).toContain('<TreatWarningsAsErrors>true</TreatWarningsAsErrors>')
    }
  })
  it('type-checks on Linux in every full run, scopes Windows/macOS Check to OS-sensitive checks, and states its job count truly', () => {
    const yaml = readFileSync('.github/workflows/ci.yml', 'utf8')
    // Windows and macOS skip tsc and electron-vite build and run the OS-sensitive Vitest/.NET scope; Linux proves the full set.
    expect(yaml).toContain("VARIA_CHECK_SKIP: ${{ matrix.os != 'ubuntu-24.04' && 'typecheck,build' || '' }}${{ needs.scope.outputs.dotnet == 'false' && ',dotnet' || '' }}\n")
    expect(yaml).toContain("VARIA_CHECK_SCOPE: ${{ matrix.os != 'ubuntu-24.04' && 'os' || '' }}")
    expect(workflow.get('check')!.matrix.get('os')!.split(', ')).toContain('ubuntu-24.04')
    // A pull request leaves out the one macOS job.
    const count = own.reduce((sum, [, job]) => sum + matrixSize(job), 0) - 1
    expect(yaml).toContain(`runs ${count + 2} jobs: ${count} validation jobs plus scope and result.`)
  })
  it('retries transient Docker pulls and surfaces persistent failures', async () => {
    let calls = 0
    await pullWithRetry('example/image:latest', {
      attempts: 3,
      delayMs: 1,
      run: () => { if (++calls < 3) throw new Error('transient pull error') }
    })
    expect(calls).toBe(3)
    await expect(pullWithRetry('example/image:latest', {
      attempts: 2,
      delayMs: 1,
      run: () => { throw new Error('permanent pull error') }
    })).rejects.toThrow('permanent pull error')
  })
})
