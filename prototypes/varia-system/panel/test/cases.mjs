// Runs named cases one after another and writes them down for run.mjs.
import { deepStrictEqual } from 'node:assert'
import { writeFileSync } from 'node:fs'

export const same = (found, wanted) => deepStrictEqual(found, wanted)
export function check(condition, message) { if (!condition) throw new Error(message) }
export async function until(what, test, seconds = 30) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const found = await test()
    if (found) return found
    if (Date.now() > end) throw new Error(`Waited ${seconds} seconds for ${what}.`)
    await new Promise(done => setTimeout(done, 50))
  }
}

export async function runCases(cases) {
  const only = process.argv[2], results = []
  for (const [name, run] of Object.entries(cases)) {
    if (only && !name.includes(only)) continue
    const began = performance.now()
    let detail
    try { await run() } catch (error) { detail = error.message }
    results.push({ name, passed: detail === undefined, detail })
    console.log(`${detail === undefined ? 'passed' : 'FAILED'} ${name} (${((performance.now() - began) / 1000).toFixed(1)} s)${detail === undefined ? '' : `\n${detail}`}`)
  }
  if (process.env.VARIA_PROOF_CASES) writeFileSync(process.env.VARIA_PROOF_CASES, JSON.stringify(results))
  else if (results.some(result => !result.passed)) process.exitCode = 1
}
