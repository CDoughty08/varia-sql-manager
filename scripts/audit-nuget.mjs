import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// NuGet audit step for .github/workflows/audit.yml (docs/ci.md): fails on high and critical advisories (including
// transitive packages), reports moderate and low advisories without failing, and retries then warns without failing on
// NuGet advisory-feed outages. Local checkout/project errors fail immediately so a broken audit is never green.

const blocking = ['high', 'critical']
const knownSeverities = ['critical', 'high', 'moderate', 'low']
const localErrorPattern = /\b(MSB\d+|NU1004|NU1101|NU1102|NU1103|NU1105|NU1106|NU1605)\b|does not exist|Specify a project|has not been restored|project\.assets\.json|Unrecognized command|unknown option|allowInsecureConnections|invalid project/i
const outagePattern = /\bNU1301\b|Unable to load the service index|HttpRequestException|SocketException|\b50[234]\b|timed out|refused|No such host|Name or service not known|vulnerability data/i

/** The .NET projects whose NuGet package graphs are audited. */
export const nugetProjects = [
  'backend/Varia.Backend/Varia.Backend.csproj',
  'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
  'backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj',
  'backend/Varia.Updater/Varia.Updater.csproj',
  'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
]

/** Restore roots covering every audited project before `--no-restore` vulnerability listing. */
export const nugetRestoreTargets = [
  'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj',
  'backend/Varia.SsisRemoteHost/Varia.SsisRemoteHost.csproj'
]

/** Seconds allowed for one full audit attempt (restore if needed + all project checks) before treating it as unavailable. */
export const attemptBudgetSeconds = 60

/** Seconds to wait before each further attempt: a feed outage is retried, then reported as a warning. */
export const retryAfterSeconds = [10, 30]

/** Classifies a failed `dotnet restore` as an outage (`unavailable`) or a local/checkout error (`broken`). */
export function classifyRestoreFailure({ error, stdout = '', stderr = '', status = 1 }) {
  if (error) return { kind: error.code === 'ETIMEDOUT' ? 'unavailable' : 'broken', reason: error.message }
  const text = `${stderr}\n${stdout}`.trim()
  if (localErrorPattern.test(text)) return { kind: 'broken', reason: text.slice(0, 300) }
  if (outagePattern.test(text)) return { kind: 'unavailable', reason: text.slice(0, 300) }
  return { kind: 'broken', reason: (text || `dotnet restore exited with code ${status}`).slice(0, 300) }
}

/**
 * Parses one `dotnet list <project> package --vulnerable --include-transitive --format json` run into a structured
 * report, a feed/outage `unavailable` result, or a local `broken` failure.
 */
export function readNugetAudit(stdout, stderr = '', status = 0) {
  let report
  try { report = JSON.parse(String(stdout ?? '').replace(/^\uFEFF/, '')) } catch {
    const text = `${stderr}\n${stdout}`.trim()
    const kind = localErrorPattern.test(text) ? 'broken' : 'unavailable'
    return { kind, reason: (text || 'dotnet list package printed no JSON report').slice(0, 300) }
  }
  if (!report || typeof report !== 'object' || report.version !== 1 || !Array.isArray(report.projects) || report.projects.length === 0) {
    return { kind: 'unavailable', reason: 'dotnet list package returned an unexpected JSON report shape' }
  }
  const problems = [
    ...(Array.isArray(report.problems) ? report.problems : []),
    ...report.projects.flatMap(project => Array.isArray(project?.problems) ? project.problems : [])
  ]
  for (const problem of problems) {
    const level = String(problem?.level ?? '').toLowerCase()
    const text = String(problem?.text ?? '').trim()
    if (level === 'error' || outagePattern.test(text) || localErrorPattern.test(text)) {
      const kind = localErrorPattern.test(text) ? 'broken' : 'unavailable'
      return { kind, reason: (text || `dotnet list package reported a ${level || 'problem'}`).slice(0, 300) }
    }
  }
  if (status !== 0) {
    const text = `${stderr}\n${stdout}`.trim()
    const kind = localErrorPattern.test(text) ? 'broken' : 'unavailable'
    return { kind, reason: (text || `dotnet list package exited with code ${status}`).slice(0, 300) }
  }

  const entries = []
  for (const project of report.projects) {
    for (const framework of project?.frameworks ?? []) {
      const packages = [...(framework?.topLevelPackages ?? []), ...(framework?.transitivePackages ?? [])]
      for (const pkg of packages) {
        for (const vuln of pkg?.vulnerabilities ?? []) {
          const severity = String(vuln?.severity ?? '').toLowerCase()
          if (!knownSeverities.includes(severity)) {
            return { kind: 'broken', reason: `Unrecognized NuGet advisory severity ${JSON.stringify(vuln?.severity)} for ${pkg?.id ?? 'unknown package'}` }
          }
          entries.push({
            id: String(pkg?.id ?? ''),
            version: String(pkg?.resolvedVersion ?? pkg?.requestedVersion ?? ''),
            severity,
            advisory: String(vuln?.advisoryurl ?? vuln?.advisoryUrl ?? '')
          })
        }
      }
    }
  }
  return summarizeEntries(entries)
}

/** Combines entries from one or more project audit reports, deduplicating identical package advisories. */
export function combineNugetReports(reports) {
  return summarizeEntries(reports.flatMap(report => report.entries))
}

function summarizeEntries(rawEntries) {
  const unique = new Map()
  for (const entry of rawEntries) {
    const key = `${entry.id}@${entry.version}|${entry.severity}|${entry.advisory}`
    if (!unique.has(key)) unique.set(key, entry)
  }
  const entries = [...unique.values()]
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, total: entries.length }
  for (const entry of entries) counts[entry.severity]++
  const failing = entries.filter(entry => blocking.includes(entry.severity))
  return { kind: 'report', counts, entries, failing, failed: blocking.some(severity => counts[severity] > 0) }
}

function runDotnet(args, timeoutMs) {
  return spawnSync('dotnet', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
}

/** Runs one bounded NuGet audit attempt; skips restore once `state.restored` is true. */
export function runNugetAuditAttempt(state, { execDotnet = runDotnet, now = Date.now, budgetMs = attemptBudgetSeconds * 1000 } = {}) {
  const deadline = now() + budgetMs
  const remaining = () => deadline - now()
  const exhausted = () => ({ kind: 'unavailable', reason: `NuGet audit exceeded its ${Math.round(budgetMs / 1000)} s attempt budget` })

  if (!state.restored) {
    // Varia.Backend.Tests covers Varia.Backend and Varia.Updater; standalone projects (e.g. Varia.SsisRemoteHost) restore explicitly.
    for (const target of nugetRestoreTargets) {
      const timeout = remaining()
      if (timeout <= 0) return exhausted()
      const restore = execDotnet(['restore', target, '--nologo', '-v', 'q', '-p:NuGetAudit=false'], timeout)
      if (restore.error || restore.status !== 0) return classifyRestoreFailure(restore)
    }
    state.restored = true
  }

  const reports = []
  for (const project of nugetProjects) {
    const timeout = remaining()
    if (timeout <= 0) return exhausted()
    const listed = execDotnet(['list', project, 'package', '--vulnerable', '--include-transitive', '--format', 'json', '--no-restore'], timeout)
    if (listed.error) return { kind: listed.error.code === 'ETIMEDOUT' ? 'unavailable' : 'broken', reason: listed.error.message }
    const parsed = readNugetAudit(listed.stdout, listed.stderr, listed.status ?? 0)
    if (parsed.kind !== 'report') return parsed
    reports.push(parsed)
  }
  return combineNugetReports(reports)
}

const annotate = (level, message) => console.log(process.env.GITHUB_ACTIONS ? `::${level}::${message}` : `${level}: ${message}`)

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const state = { restored: false }
  for (let attempt = 0; ; attempt++) {
    const result = runNugetAuditAttempt(state)
    if (result.kind === 'report') {
      const { counts, failing } = result
      console.log(`NuGet audit: ${counts.critical} critical, ${counts.high} high, ${counts.moderate} moderate, ${counts.low} low.`)
      for (const entry of failing) console.log(`  ${entry.severity}: ${entry.id} ${entry.version}${entry.advisory ? ` (${entry.advisory})` : ''}`)
      if (result.failed) {
        annotate('error', 'NuGet audit reports high or critical advisories: upgrade or pin the package and update backend/Varia.Backend/packages.lock.json.')
        process.exitCode = 1
      }
      break
    }
    if (result.kind === 'broken') {
      annotate('error', `NuGet audit could not run (${result.reason}), so nothing was audited.`)
      process.exitCode = 1
      break
    }
    if (attempt === retryAfterSeconds.length) {
      annotate('warning', `NuGet audit gave no report after ${attempt + 1} attempts (${result.reason}), so nothing was audited. The advisory feed may be down; the next run audits again.`)
      break
    }
    console.log(`NuGet audit gave no report (${result.reason}); retrying in ${retryAfterSeconds[attempt]} s.`)
    await delay(retryAfterSeconds[attempt] * 1000)
  }
}
