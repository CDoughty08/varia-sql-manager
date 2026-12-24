// Only known documentation paths can bypass the platform builds and runtime checks, and only known paths a part of them.
// Git supplies the complete diff (including both sides of renames), without GitHub's path-filter file limit.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const documentationPaths = ['README.md', 'CHANGELOG.md', 'AGENTS.md', 'CLAUDE.md']
// Nothing builds, typechecks or packages these folders; the docs lane's source-only vitest still checks the generated
// files in them (theme schema and tokens, metrics, commands and the other catalogue pages).
export const documentationFolders = ['docs/', 'prototypes/']
const documentation = path => documentationPaths.includes(path) || documentationFolders.some(folder => path.startsWith(folder) && path.length > folder.length)
export function scopeForPaths(paths) {
  return paths.length > 0 && paths.every(documentation) ? 'docs' : 'full'
}

/**
 * Paths no .NET project compiles, embeds or reads, so a change to only these cannot change a .NET check's result. Data files
 * under tests/fixtures are left out, as both languages' checks read them, and so is the one shared source the backend
 * embeds. tests/ci-scope.test.ts fails when a .NET project starts reading a path listed here.
 */
const embeddedInDotnet = ['src/shared/ordinal-casing.ts']
const withoutDotnet = [/^src\/(main|preload|renderer|shared)\//, /^tests\/[^/]+\.ts$/, /^tests\/bench\//, /^tests\/fixtures\/.+\.(ts|tsx|mjs)$/, /^scripts\/[^/]+-smoke\.mjs$/, /^scripts\/fixtures\//]
/** Paths neither the app nor the smoke suites use: vitest's test files and the .NET test projects. The benchmarks do run a .NET test project. */
const withoutSmoke = [/^tests\/[^/]+\.test\.ts$/, /^backend\/Varia\.(Backend|SsisHost|SsisRemoteHost)\.Tests\//]

/** What a full run needs for these paths: the .NET checks and the smoke suites. Unknown paths need both, and every full run has the rest. */
export function partsForPaths(paths) {
  const only = patterns => paths.length > 0 && paths.every(path => documentation(path) || !embeddedInDotnet.includes(path) && patterns.some(pattern => pattern.test(path)))
  return { dotnet: !only(withoutDotnet), smoke: !only(withoutSmoke) }
}

export function changeRange(eventName, event) {
  const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value)
  if (eventName === 'pull_request') {
    const base = event.pull_request?.base?.sha, head = event.pull_request?.head?.sha
    // Compare the whole PR to its merge base, including code from earlier commits and stacked PR bases.
    if (sha(base) && sha(head)) return `${base}...${head}`
  }
  return undefined
}

/** The run's mode, and for a full run which parts it needs. Anything but a pull request with a readable diff needs all. */
export function detectScope(eventName, event, options) {
  return detectRun(eventName, event, options).mode
}

const everything = { mode: 'full', dotnet: true, smoke: true }
export function detectRun(eventName, event, { regressionSuite = 'none', diff = range => execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range, '--'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }), warn = console.warn } = {}) {
  if (eventName === 'workflow_dispatch') return { ...everything, mode: regressionSuite === 'docs' ? 'docs' : regressionSuite && regressionSuite !== 'none' ? 'regressions' : 'full' }
  // Main runs supersede one another, so even a docs-only push must replace the complete work it may cancel.
  if (eventName !== 'pull_request') return everything
  const range = changeRange(eventName, event)
  if (!range) return everything
  try {
    const paths = diff(range).split('\0').filter(Boolean)
    return { mode: scopeForPaths(paths), ...partsForPaths(paths) }
  } catch {
    // Missing history (for example a force push) must run more checks, never silently omit them.
    warn('Could not compare the complete change; running full CI.')
    return everything
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { mode, dotnet, smoke } = detectRun(process.env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')), { regressionSuite: process.env.REGRESSION_SUITE })
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\ndotnet=${dotnet}\nsmoke=${smoke}\n`)
  console.log(`CI scope: ${mode}${mode === 'full' ? `${dotnet ? '' : ', without the .NET checks'}${smoke ? '' : ', without the smoke suites'}` : ''}`)
}
