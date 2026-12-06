import { describe, expect, it } from 'vitest'
import { readAudit, retryAfterSeconds } from '../scripts/audit.mjs'
import { attemptBudgetSeconds, classifyRestoreFailure, combineNugetReports, nugetProjects, nugetRestoreTargets, readNugetAudit, retryAfterSeconds as nugetRetryAfterSeconds, runNugetAuditAttempt } from '../scripts/audit-nuget.mjs'

// scripts/audit.mjs tells an advisory from an advisory endpoint that gave no report: a bare `npm audit` exits non-zero for
// both, which failed every pull request on an npm outage (#310).

const report = (counts: Record<string, number>, vulnerabilities: Record<string, unknown> = {}) =>
  JSON.stringify({ auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0, ...counts } } })

describe('dependency audit', () => {
  it('fails on a high or critical advisory and names the package and the advisory', () => {
    const result = readAudit(report({ high: 1, moderate: 1, total: 2 }, {
      undici: { name: 'undici', severity: 'high', via: [{ title: 'Request smuggling', url: 'https://github.com/advisories/GHSA-4w7w-5xrc-9h26', severity: 'high' }] },
      '@electron/get': { name: '@electron/get', severity: 'high', via: ['undici'] },
      minimatch: { name: 'minimatch', severity: 'moderate', via: [{ title: 'ReDoS', url: 'https://github.com/advisories/GHSA-g3hv-75wg-m249' }] }
    }))
    expect(result).toMatchObject({ kind: 'report', failed: true })
    expect(result.kind === 'report' && result.failing).toEqual([
      { name: 'undici', severity: 'high', advisories: ['https://github.com/advisories/GHSA-4w7w-5xrc-9h26'] },
      { name: '@electron/get', severity: 'high', advisories: ['through undici'] }
    ])
    expect(readAudit(report({ critical: 2, total: 2 }))).toMatchObject({ kind: 'report', failed: true })
  })
  it('passes with only moderate and low advisories, or none', () => {
    expect(readAudit(report({ moderate: 3, low: 1, total: 4 }))).toMatchObject({ kind: 'report', failed: false, failing: [] })
    expect(readAudit(report({}))).toMatchObject({ kind: 'report', failed: false })
  })
  it('reads an endpoint error, an empty reply or a partial report as no report, never as a pass or an advisory', () => {
    expect(readAudit(JSON.stringify({ error: { code: 'ENOAUDIT', summary: 'Your configured registry does not support audit requests.', detail: '' } })))
      .toEqual({ kind: 'unavailable', reason: 'Your configured registry does not support audit requests.' })
    expect(readAudit(JSON.stringify({ error: { code: 'ETIMEDOUT' } }))).toEqual({ kind: 'unavailable', reason: 'ETIMEDOUT' })
    expect(readAudit('')).toMatchObject({ kind: 'unavailable' })
    expect(readAudit('<html>503 Service Unavailable</html>')).toMatchObject({ kind: 'unavailable' })
    expect(readAudit('null')).toMatchObject({ kind: 'unavailable' })
    expect(readAudit(JSON.stringify({ metadata: { vulnerabilities: { moderate: 1 } } }))).toMatchObject({ kind: 'unavailable' })
    expect(readAudit(JSON.stringify({ error: { summary: 'x'.repeat(1000) } }))).toEqual({ kind: 'unavailable', reason: 'x'.repeat(300) })
  })
  it('fails on errors about the checkout itself, which are not an outage', () => {
    expect(readAudit(JSON.stringify({ error: { code: 'ENOLOCK', summary: 'This command requires an existing lockfile.', detail: '' } })))
      .toEqual({ kind: 'broken', reason: 'This command requires an existing lockfile.' })
    expect(readAudit(JSON.stringify({ error: { code: 'EJSONPARSE' } }))).toEqual({ kind: 'broken', reason: 'EJSONPARSE' })
  })
  it('retries a missing report within the step\'s five minutes', () => {
    expect(retryAfterSeconds.length).toBeGreaterThan(0)
    // Each attempt is bounded at 60 s (scripts/audit.mjs).
    expect(retryAfterSeconds.reduce((sum, seconds) => sum + seconds, 0) + 60 * (retryAfterSeconds.length + 1)).toBeLessThan(300)
  })
})

const nugetReport = (frameworks?: unknown[], problems?: unknown[], projectProblems?: unknown[]) => JSON.stringify({
  version: 1,
  parameters: '--vulnerable --include-transitive',
  sources: ['https://api.nuget.org/v3/index.json'],
  ...(problems ? { problems } : {}),
  projects: [{
    path: 'backend/Varia.Backend/Varia.Backend.csproj',
    ...(frameworks ? { frameworks } : {}),
    ...(projectProblems ? { problems: projectProblems } : {})
  }]
})

describe('NuGet dependency audit', () => {
  it('audits all shipped modern .NET projects including standalone Varia.SsisRemoteHost', () => {
    expect(nugetProjects).toEqual([
      'backend/Varia.Backend/Varia.Backend.csproj',
      'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
      'backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj',
      'backend/Varia.Updater/Varia.Updater.csproj',
      'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
    ])
    expect(nugetRestoreTargets).toEqual([
      'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
      'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
    ])
  })
  it('fails on high or critical top-level and transitive advisories and deduplicates across projects', () => {
    const first = readNugetAudit(nugetReport([{
      framework: 'net11.0',
      topLevelPackages: [{
        id: 'TopPkg', requestedVersion: '1.0.0', resolvedVersion: '1.0.0',
        vulnerabilities: [{ severity: 'Moderate', advisoryurl: 'https://github.com/advisories/GHSA-mod' }]
      }],
      transitivePackages: [{
        id: 'System.Security.Cryptography.Pkcs', resolvedVersion: '10.0.0',
        vulnerabilities: [
          { severity: 'High', advisoryurl: 'https://github.com/advisories/GHSA-high' },
          { severity: 'Critical', advisoryUrl: 'https://github.com/advisories/GHSA-crit' }
        ]
      }]
    }]))
    expect(first).toMatchObject({ kind: 'report', failed: true, counts: { critical: 1, high: 1, moderate: 1, low: 0, total: 3 } })
    if (first.kind !== 'report') throw new Error('expected NuGet audit report')
    expect(first.failing).toEqual([
      { id: 'System.Security.Cryptography.Pkcs', version: '10.0.0', severity: 'high', advisory: 'https://github.com/advisories/GHSA-high' },
      { id: 'System.Security.Cryptography.Pkcs', version: '10.0.0', severity: 'critical', advisory: 'https://github.com/advisories/GHSA-crit' }
    ])
    const combined = combineNugetReports([first, first])
    expect(combined).toMatchObject({ kind: 'report', failed: true, counts: { critical: 1, high: 1, moderate: 1, low: 0, total: 3 } })
  })
  it('passes with only moderate and low advisories, or none', () => {
    expect(readNugetAudit(nugetReport())).toMatchObject({ kind: 'report', failed: false, counts: { critical: 0, high: 0, moderate: 0, low: 0, total: 0 }, failing: [] })
    expect(readNugetAudit(nugetReport([{
      framework: 'net11.0',
      transitivePackages: [{ id: 'LowPkg', resolvedVersion: '2.0.0', vulnerabilities: [{ severity: 'Low', advisoryurl: 'https://github.com/advisories/GHSA-low' }] }]
    }]))).toMatchObject({ kind: 'report', failed: false, counts: { critical: 0, high: 0, moderate: 0, low: 1, total: 1 }, failing: [] })
  })
  it('treats feed outages as unavailable and checkout or CLI errors as broken', () => {
    expect(readNugetAudit('', 'error: Unable to load the service index for source https://api.nuget.org/v3/index.json.', 1)).toMatchObject({ kind: 'unavailable' })
    expect(readNugetAudit(nugetReport(undefined, [{ level: 'error', text: 'Unable to load the service index for source https://api.nuget.org/v3/index.json.' }]), '', 1)).toMatchObject({ kind: 'unavailable' })
    // Per-project problems (even with exit status 0) must not silently report zero advisories.
    expect(readNugetAudit(nugetReport(undefined, undefined, [{ level: 'warning', text: 'Unable to load the service index for source https://api.nuget.org/v3/index.json.' }]), '', 0)).toMatchObject({ kind: 'unavailable' })
    expect(readNugetAudit(nugetReport(undefined, undefined, [{ level: 'error', text: 'Project has not been restored. Missing project.assets.json.' }]), '', 0)).toMatchObject({ kind: 'broken' })
    expect(readNugetAudit('null')).toMatchObject({ kind: 'unavailable' })
    expect(readNugetAudit(nugetReport(undefined, [{ level: 'error', text: "Project has not been restored. Missing project.assets.json." }]), '', 1)).toMatchObject({ kind: 'broken' })
    expect(readNugetAudit('', 'MSB1009: Project file does not exist.', 1)).toMatchObject({ kind: 'broken' })
    expect(readNugetAudit(nugetReport([{ framework: 'net11.0', topLevelPackages: [{ id: 'Bad', resolvedVersion: '1.0.0', vulnerabilities: [{ severity: 'Severe' }] }] }]))).toMatchObject({ kind: 'broken' })
    expect(classifyRestoreFailure({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) })).toMatchObject({ kind: 'unavailable' })
    expect(classifyRestoreFailure({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) })).toMatchObject({ kind: 'broken' })
    expect(classifyRestoreFailure({ stderr: 'error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.', status: 1 })).toMatchObject({ kind: 'unavailable' })
    expect(classifyRestoreFailure({ stderr: 'error NU1004: The packages lock file is inconsistent with the project dependencies.', status: 1 })).toMatchObject({ kind: 'broken' })
  })
  it('enforces one shared per-attempt budget within the step\'s five minutes and skips restore on retries after success', () => {
    expect(nugetRetryAfterSeconds.length).toBeGreaterThan(0)
    expect(attemptBudgetSeconds).toBeGreaterThan(0)
    expect(nugetRetryAfterSeconds.reduce((sum: number, seconds: number) => sum + seconds, 0) + attemptBudgetSeconds * (nugetRetryAfterSeconds.length + 1)).toBeLessThan(300)

    // First attempt: both restores succeed, first project list hits an outage; second attempt skips restore.
    const state = { restored: false }, calls: { cmd: string; timeoutMs: number }[] = []
    let clock = 1000
    const first = runNugetAuditAttempt(state, {
      now: () => clock,
      budgetMs: 60_000,
      execDotnet: (args, timeoutMs) => {
        calls.push({ cmd: args[0], timeoutMs })
        if (args[0] === 'restore') { clock += 5_000; return { status: 0, stdout: '', stderr: '' } }
        return { status: 1, stdout: '', stderr: 'Unable to load the service index for source https://api.nuget.org/v3/index.json.' }
      }
    })
    expect(first).toMatchObject({ kind: 'unavailable' })
    expect(state.restored).toBe(true)
    expect(calls).toEqual([
      { cmd: 'restore', timeoutMs: 60_000 },
      { cmd: 'restore', timeoutMs: 55_000 },
      { cmd: 'list', timeoutMs: 50_000 }
    ])

    calls.length = 0
    clock = 1000
    const second = runNugetAuditAttempt(state, {
      now: () => clock,
      budgetMs: 60_000,
      execDotnet: (args, timeoutMs) => {
        calls.push({ cmd: args[0], timeoutMs })
        clock += 5_000
        return { status: 0, stdout: nugetReport(), stderr: '' }
      }
    })
    expect(second).toMatchObject({ kind: 'report', failed: false })
    expect(calls).toEqual([
      { cmd: 'list', timeoutMs: 60_000 },
      { cmd: 'list', timeoutMs: 55_000 },
      { cmd: 'list', timeoutMs: 50_000 },
      { cmd: 'list', timeoutMs: 45_000 },
      { cmd: 'list', timeoutMs: 40_000 }
    ])

    // When elapsed time exhausts the shared attempt budget mid-attempt, stop immediately as unavailable.
    clock = 1000
    const timedOut = runNugetAuditAttempt({ restored: true }, {
      now: () => clock,
      budgetMs: 10_000,
      execDotnet: () => { clock += 12_000; return { status: 0, stdout: nugetReport(), stderr: '' } }
    })
    expect(timedOut).toMatchObject({ kind: 'unavailable' })
  })
})
