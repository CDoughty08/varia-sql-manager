import { cpSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fetchDebugger } from './fetch.mjs'
import { Debugger } from './debugger.mjs'
import { buildHost, hostFile, Target } from './target.mjs'
const program = await fetchDebugger(); buildHost()
const pause = ms => new Promise(done => setTimeout(done, ms))
const attempt = async (t, wait = 0) => {
  const d = new Debugger(program), begin = Date.now(); let said
  try { await d.attach(t.processId, []); said = `ok ${d.attachMs} ms`; if (wait) await pause(wait); await d.ask('disconnect', { terminateDebuggee: false }); const b = Date.now(); await Promise.race([d.exited, pause(70000).then(() => { said += ' STILL RUNNING' })]); said += ` left ${Date.now() - b}` } catch (error) { said = `${error.message} after ${Date.now() - begin} ms, output ${JSON.stringify(d.seen('output'))}` }
  d.kill(); return said
}
for (const wait of [0, 0, 0, 3000, 3000]) {
  const t = await Target.start(), said = []
  for (let i = 0; i < 4; i++) said.push(await attempt(t, wait))
  await pause(3000); said.push(await attempt(t, wait))
  console.log(`TRIAL wait ${wait}: ${said.join(' ; ')}`); await t.end()
}
if (process.platform === 'darwin') {
  process.env.DOTNET_ROOT ??= dirname(execFileSync('/bin/sh', ['-c', 'readlink -f "$(command -v dotnet)"'], { encoding: 'utf8' }).trim())
  const own = join(dirname(hostFile), 'Varia.Proof.DebugLines.Host')
  const copy = mkdtempSync(join(tmpdir(), 'trial-')); cpSync(dirname(hostFile), copy, { recursive: true })
  for (const [name, args] of [['dotnet in place', ['dotnet', [hostFile]]], ['own in place', [own, []]], ['own in copy', [join(copy, 'Varia.Proof.DebugLines.Host'), []]], ['dotnet in copy', ['dotnet', [join(copy, 'Varia.Proof.DebugLines.Host.dll')]]]]) {
    const t = await Target.start(...args)
    const v = spawnSync('vmmap', ['-interleaved', String(t.processId)], { encoding: 'utf8' })
    console.log(`TRIAL ${name}: ${await attempt(t)}; vmmap ${v.status} ${v.stderr.trim().slice(0, 300)} ${v.stdout.split('\n').filter(l => l.includes('libcoreclr')).length} lines`)
    await t.end()
  }
}
process.exit(0)
