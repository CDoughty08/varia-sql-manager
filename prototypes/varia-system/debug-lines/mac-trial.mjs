import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fetchDebugger } from './fetch.mjs'
import { Debugger } from './debugger.mjs'
import { buildHost, hostFile, Target } from './target.mjs'
const program = await fetchDebugger(); buildHost()
const pause = ms => new Promise(done => setTimeout(done, ms))
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'trial-'))
const attempt = async (t, wait = 0, log) => {
  const d = new Debugger(program, log ? [`--log=${log}`] : []), begin = Date.now(); let said
  try { await d.attach(t.processId, []); said = `ok ${d.attachMs}`; if (wait) await pause(wait); await d.ask('disconnect', { terminateDebuggee: false }); await Promise.race([d.exited, pause(5000).then(() => { said += ' STILL RUNNING' })]) } catch (error) { said = `${error.message} after ${Date.now() - begin} ms` }
  d.kill(); await d.exited; return said
}
const matrix = async () => {
  await Promise.all([0, 100, 300, 1000, 2000].flatMap(wait => [1, 2, 3].map(async () => {
    const t = await Target.start(), said = []
    for (let i = 0; i < 4; i++) said.push(await attempt(t, wait))
    console.log(`TRIAL wait ${wait}: ${said.join(' ; ')}`); await t.end()
  })))
}
const own = join(dirname(hostFile), 'Varia.Proof.DebugLines.Host') + (process.platform === 'win32' ? '.exe' : '')
const dotnet = realpathSync(execFileSync(process.platform === 'win32' ? 'where' : 'which', ['dotnet'], { encoding: 'utf8' }).split(/\r?\n/)[0])
process.env.DOTNET_ROOT ??= dirname(dotnet)
console.log(`TRIAL DOTNET_ROOT ${process.env.DOTNET_ROOT === dirname(dotnet)}`)
const kinds = [['dotnet', ['dotnet', [hostFile]]], ['own', [own, []]]]
if (process.platform === 'darwin') {
  const all = ['cs.allow-jit', 'cs.disable-library-validation', 'cs.allow-dyld-environment-variables', 'get-task-allow']
  const sign = (name, file, names, hard) => {
    const list = join(work, `${name}.plist`)
    writeFileSync(list, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${names.map(n => `<key>com.apple.security.${n}</key><true/>`).join('')}</dict></plist>`)
    execFileSync('codesign', ['--force', '--sign', '-', ...hard ? ['--options', 'runtime'] : [], ...names.length ? ['--entitlements', list] : [], file], { stdio: 'pipe' })
  }
  const copyOwn = (name, names, hard) => { const f = join(work, name); cpSync(dirname(hostFile), f, { recursive: true }); const p = join(f, 'Varia.Proof.DebugLines.Host'); if (names) sign(name, p, names, hard); return [p, []] }
  kinds.push(['own copy', copyOwn('own-copy')], ['own gta', copyOwn('own-gta', ['get-task-allow'], false)], ['own all hardened', copyOwn('own-all', all, true)], ['own hardened no gta', copyOwn('own-nogta', all.slice(0, 3), true)])
  const root = join(work, 'root'); mkdirSync(root)
  for (const f of ['host', 'shared']) symlinkSync(join(dirname(dotnet), f), join(root, f))
  cpSync(dotnet, join(root, 'dotnet')); kinds.push(['dotnet copied', [join(root, 'dotnet'), [hostFile]]])
  const r2 = join(work, 'root2'); cpSync(root, r2, { recursive: true, verbatimSymlinks: true }); execFileSync('codesign', ['--remove-signature', join(r2, 'dotnet')]); sign('dn', join(r2, 'dotnet'), [], false); kinds.push(['dotnet adhoc none', [join(r2, 'dotnet'), [hostFile]]])
  const r3 = join(work, 'root3'); cpSync(root, r3, { recursive: true, verbatimSymlinks: true }); execFileSync('codesign', ['--remove-signature', join(r3, 'dotnet')]); sign('dg', join(r3, 'dotnet'), ['get-task-allow'], false); kinds.push(['dotnet adhoc gta', [join(r3, 'dotnet'), [hostFile]]])
}
for (const [name, args] of kinds) {
  try {
    const t = await Target.start(...args), log = join(work, `${name}.log`)
    console.log(`TRIAL ${name}: ${await attempt(t, 1000, log)}`)
    const temp = readdirSync(tmpdir()).filter(f => f.includes(`-${t.processId}-`)).map(f => f.replace(/\d{6,}/g, 'N'))
    console.log(`TRIAL   files ${temp.join(' ')}; log ${existsSync(log) ? readFileSync(log, 'utf8').slice(-600).replace(/\n/g, ' | ') : 'none'}`)
    if (process.platform === 'darwin') {
      const v = spawnSync('lsof', ['-p', String(t.processId)], { encoding: 'utf8', timeout: 20000 })
      console.log(`TRIAL   coreclr ${v.stdout?.split('\n').filter(l => /libcoreclr|dbi|hostfxr/.test(l)).map(l => l.split(/\s+/).at(-1)).join(' ')}`)
    }
    await t.end()
  } catch (error) { console.log(`TRIAL ${name}: ERROR ${error.message}`) }
}
await matrix()
process.exit(0)
