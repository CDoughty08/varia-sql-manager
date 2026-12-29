// Only for finding the red Mac case: runs it again and again and says how often it passed. It is taken out again.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const times = Number(process.argv[2]), panel = fileURLToPath(new URL('panel.mjs', import.meta.url))
let passed = 0
for (let i = 0; i < times; i++) {
  const { stdout } = spawnSync(process.execPath, [panel, 'typing goes on'], { encoding: 'utf8', env: { ...process.env, VARIA_PROOF_CASES: '' } })
  if (/^passed typing/m.test(stdout)) passed++; else console.log(stdout)
}
console.log(`The case passed ${passed} of ${times} times.`)
