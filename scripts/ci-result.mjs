// One required check covers both documentation-only runs and the complete platform matrices.
import { pathToFileURL } from 'node:url'

export const fullJobs = ['check', 'live', 'smoke-linux', 'smoke-windows', 'bench-linux']
/** The jobs a change that cannot reach the smoke suites leaves out (ci-scope.mjs, smoke). */
export const smokeJobs = ['smoke-linux', 'smoke-windows']
export function resultProblems(needs) {
  const { mode, dotnet, smoke } = needs.scope?.outputs ?? {}
  if (needs.scope?.result !== 'success' || !['full', 'docs', 'regressions'].includes(mode)) return ['CI scope did not succeed with a known mode.']
  if (![dotnet, smoke].every(part => part === 'true' || part === 'false')) return ['CI scope did not say which parts the change needs.']
  const required = mode === 'full' ? fullJobs.filter(name => smoke === 'true' || !smokeJobs.includes(name)) : [mode]
  return [...fullJobs, 'docs', 'regressions'].flatMap(name => {
    const expected = required.includes(name) ? 'success' : 'skipped'
    return needs[name]?.result === expected ? [] : [`${name}: expected ${expected}, received ${needs[name]?.result ?? 'missing'}`]
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = resultProblems(JSON.parse(process.env.CI_NEEDS))
  if (problems.length) {
    console.error(problems.join('\n'))
    process.exitCode = 1
  } else console.log('All checks required for this change passed.')
}
