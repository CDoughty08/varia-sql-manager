// For a person who attaches an editor: node prototypes/varia-system/debug-lines/open.mjs
// It starts the process, runs the code every few seconds, and compiles it again when Enter is pressed. ATTACH.md has the steps.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { buildHost, Target } from './target.mjs'

const here = dirname(fileURLToPath(import.meta.url)), folder = join(here, 'artifacts', 'attach')
rmSync(folder, { recursive: true, force: true })
mkdirSync(join(folder, '.vscode'), { recursive: true })
for (const name of ['Prices.cs', 'Order.cs']) copyFileSync(join(here, 'samples', name), join(folder, name))
const order = join(folder, 'Order.cs')
buildHost()
const target = await Target.start()
let version = 0
const load = async () => {
  const id = `order-${version + 1}`
  await target.load(id, 'Order', order, join(folder, 'compiled', id), { buildsOn: ['prices'] })
  version++
}
await target.load('prices', 'Prices', join(folder, 'Prices.cs'), join(folder, 'compiled', 'prices'))
await load()
writeFileSync(join(folder, '.vscode', 'launch.json'), JSON.stringify({ version: '0.2.0', configurations: [{ name: 'Attach to the proof', type: 'coreclr', request: 'attach', processId: String(target.processId) }] }, null, 2))

console.log(`
Process number  ${target.processId}
Source          ${order}

Press Enter to compile Order.cs again and run the new code. Type q and Enter to end.
`)
let running = false
const timer = setInterval(async () => {
  // While your debugger holds it, the next run waits.
  if (running) return
  running = true
  const now = version
  try { console.log(`version ${now}: ${await target.run(`order-${now}`, 'pencil 7')}`) } catch (error) { if (!target.ended) console.log(error.message) } finally { running = false }
}, 3000)
const input = createInterface({ input: process.stdin })
input.on('line', async line => {
  if (line.trim() === 'q') return input.close()
  try { await load(); console.log(`Compiled and loaded as version ${version}.`) } catch (error) { console.log(error.message) }
})
input.on('close', async () => { clearInterval(timer); await target.end() })
target.exited.then(() => { clearInterval(timer); input.close() })
