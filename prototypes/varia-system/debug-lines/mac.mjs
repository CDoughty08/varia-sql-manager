// What a Mac needs before a debugger may attach: the same stop in our own program, with different
// signatures. It must be the last command of its phase, because its last cases leave a question of macOS open.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fetchDebugger } from './fetch.mjs'
import { finish, holds, lineOf, madeUp, runAsync, runGroups, same, standsAt, text } from './group.mjs'
import { buildHost, hostFile } from './target.mjs'

const say = (title, program, args) => {
  const { stdout, stderr, status, signal, error } = spawnSync(program, args, { encoding: 'utf8', timeout: 30_000 })
  console.log(`${title}: ${[stdout, stderr].join('\n').split('\n').map(line => line.trim()).filter(line => line && !/^(Executable|Authority)=/.test(line)).join(' | ')} [${error?.message ?? signal ?? status}]`)
}

const program = await fetchDebugger()
buildHost()
const work = mkdtempSync(join(tmpdir(), 'varia-debug-mac-'))
try {
  const dotnet = execFileSync('/bin/sh', ['-c', 'readlink -f "$(command -v dotnet)"'], { encoding: 'utf8' }).trim()
  say('macOS', 'sw_vers', ['-productVersion'])
  say('System Integrity Protection', 'csrutil', ['status'])
  say('Developer mode', 'DevToolsSecurity', ['-status'])
  for (const file of readdirSync(dirname(program))) say(`Signature of ${file}`, 'codesign', ['--display', '--verbose=2', '--entitlements', '-', join(dirname(program), file)])
  say('Signature of dotnet', 'codesign', ['--display', '--verbose=2', '--entitlements', '-', dotnet])
  say('Gatekeeper on the debugger', 'spctl', ['--assess', '--type', 'execute', '--verbose', program])
  say('Marks on the debugger', 'xattr', [program])

  const entitlements = names => {
    const file = join(work, 'entitlements.plist')
    writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${names.map(name => `<key>${name}</key><true/>`).join('')}</dict></plist>`)
    return file
  }
  // Our program with a signature of its own, which is ad hoc, as nobody here has a certificate.
  const signed = (name, names, hardened) => {
    const folder = join(work, name.replace(/\W+/g, '-'))
    cpSync(dirname(hostFile), folder, { recursive: true })
    const own = join(folder, 'Varia.Proof.DebugLines.Host')
    if (names) execFileSync('codesign', ['--force', '--sign', '-', ...hardened ? ['--options', 'runtime'] : [], '--entitlements', entitlements(names), own], { stdio: 'pipe' })
    say(`Signature of our program, ${name}`, 'codesign', ['--display', '--verbose=2', '--entitlements', '-', own])
    return [own, []]
  }
  process.env.DOTNET_ROOT ??= dirname(dotnet)
  const right = 'com.apple.security.get-task-allow', jit = ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.disable-library-validation']
  const stops = name => async (g, add) => {
    await g.load('prices', 'Prices', g.Prices)
    await g.load('order', 'Order', g.Order, { buildsOn: ['prices'] })
    await add(`stops in our own program, ${name}`, async () => {
      // More than once, because leaving a process can block the next debugger on a Mac.
      for (let time = 1; time <= 3; time++) {
        const one = await g.attach([[g.Order, [lineOf(g.Order, 'stop: after the wait')]]]), made = madeUp(), run = await g.runToStop(one, 'order', made.input)
        standsAt(run.stop, g.Order, 'stop: after the wait', runAsync)
        holds(run.stop, { product: text(made.product), price: String(made.price) })
        same(`${made.count} ${made.product}: ${made.price}`, await run.finish(), 'result')
        await one.detach()
      }
    })
  }
  const kinds = { 'signed with get-task-allow': [[right], false], 'signed and hardened with get-task-allow': [[...jit, right], true] }
  const cases = await runGroups(program, Object.fromEntries(Object.entries(kinds).map(([name, how]) => [name, { host: signed(name, ...how), steps: stops(name) }])))

  // As a browser marks what it downloads.
  const marked = join(work, 'marked')
  cpSync(dirname(program), marked, { recursive: true })
  for (const file of readdirSync(marked)) execFileSync('xattr', ['-w', 'com.apple.quarantine', '0081;00000000;Safari;', join(marked, file)])
  say('The debugger with the mark of a download', join(marked, 'dncdbg'), ['--version'])

  // The last thing here: until somebody answers the question of macOS, no debugger can attach to anything on this machine.
  const asks = () => execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8' }).split('\n').some(line => line.endsWith('/SecurityAgent'))
  const refuses = async g => {
    try { await g.attach([]) } catch (error) { return error.message }
    throw new Error('it was attached')
  }
  cases.push(...await runGroups(program, {
    unsigned: { host: signed('as the build signs it'), async steps(g, add) {
      await add('without get-task-allow, macOS asks for a password instead of letting the debugger in', async () => {
        same(false, asks(), 'macOS asks already')
        const why = await refuses(g)
        same(true, asks(), 'macOS asks')
        return why
      })
    } }
  }))
  cases.push(...await runGroups(program, {
    blocked: { async steps(g, add) { await add('while that question is open, no debugger gets into any other process either', () => refuses(g)) } }
  }))
  finish(cases)
} finally { rmSync(work, { recursive: true, force: true }) }
