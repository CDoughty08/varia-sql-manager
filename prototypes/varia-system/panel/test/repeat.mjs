// Runs one case of the panel again and again and says how often it passed. It is taken out again.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [, , times, name] = process.argv, panel = fileURLToPath(new URL('panel.mjs', import.meta.url))
let passed = 0
for (let i = 0; i < Number(times); i++) {
  const { stdout } = spawnSync(process.execPath, [panel, name], { encoding: 'utf8', env: { ...process.env, VARIA_PROOF_CASES: '' } })
  if (/^passed /m.test(stdout)) passed++; else console.log(stdout)
}
console.log(`"${name}" passed ${passed} of ${times} times.`)
