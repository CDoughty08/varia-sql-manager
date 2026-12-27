// The scripted debug sessions. Each group has a process and a debugger of its own, so they run side by side and one that
// fails takes no other along.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { hashOf, within } from './debugger.mjs'
import { checked, fetchDebugger } from './fetch.mjs'
import { change, finish, holds, lineOf, madeUp, priceOf, runAsync, runGroups, same, standsAt, text } from './group.mjs'
import { buildHost } from './target.mjs'

// --- The groups ---

const groups = {
  first: { async steps(g, add) {
    await g.load('prices', 'Prices', g.Prices)
    await g.load('order', 'Order', g.Order, { buildsOn: ['prices'] })
    // It has run before anybody debugs it, as in a process that is already at work.
    const early = madeUp()
    same(`${early.count} ${early.product}: ${early.price}`, await g.target.run('order', early.input), 'result')

    const one = await g.attach([[g.Order, [lineOf(g.Order, 'stop: before the wait')]], [g.Prices, [lineOf(g.Prices, 'stop: in the extension below')]]])
    const made = madeUp(), known = { product: text(made.product), count: String(made.count) }
    let run
    await add('stops at the line, with its call stack, two local variables and the compiled source', async () => {
      run = await g.runToStop(one, 'order', made.input)
      same('breakpoint', run.stop.reason, 'reason')
      standsAt(run.stop, g.Order, 'stop: before the wait', runAsync)
      holds(run.stop, known)
      same(['Program.cs'], [...new Set(run.stop.frames.slice(1).filter(frame => frame.source?.path).map(frame => basename(frame.source.path)))], 'files of the callers')
      return `${run.stop.frames.length} frames`
    })
    await add('steps into the extension that another one calls, stops in it, and steps out', async () => {
      const inside = await run.move('stepIn')
      same('step', inside.reason, 'reason')
      // First at the brace that opens the method, as in other debuggers.
      same([priceOf, g.Prices, lineOf(g.Prices, 'int single') - 1], [inside.frames[0].name, inside.frames[0].source?.path, inside.frames[0].line], 'after the step into')
      standsAt(await run.move('next'), g.Prices, 'int single', priceOf)
      const later = await run.go()
      same('breakpoint', later.reason, 'reason')
      standsAt(later, g.Prices, 'stop: in the extension below', priceOf)
      holds(later, { single: String(made.product.length * 100), total: String(made.price) })
      same([runAsync, g.Order, lineOf(g.Order, 'stop: before the wait')], [later.frames[1].name, later.frames[1].source?.path, later.frames[1].line], 'the caller')
      // The caller has local variables too.
      same(known.product, (await one.locals(later.frames[1])).product, 'product in the caller')
      const back = await run.move('stepOut')
      standsAt(back, g.Order, 'stop: before the wait', runAsync)
    })
    await add('steps over a wait and keeps the local variables', async () => {
      const waits = await run.move('next')
      standsAt(waits, g.Order, '// the wait', runAsync)
      const after = await run.move('next')
      standsAt(after, g.Order, 'stop: after the wait', runAsync)
      holds(after, { ...known, price: String(made.price) })
      const end = await run.move('next')
      standsAt(end, g.Order, 'stop: at the end', runAsync)
      holds(end, { ...known, price: String(made.price), line: text(`${made.count} ${made.product}: ${made.price}`) })
    })
    await add('goes on to the right result', async () => same(`${made.count} ${made.product}: ${made.price}`, await run.finish(), 'result'))
    await add('leaves the process running, and can attach again', async () => {
      await one.detach()
      same(false, g.target.ended, 'the process has ended')
      const alone = madeUp()
      same(`${alone.count} ${alone.product}: ${alone.price}`, await within(g.target.run('order', alone.input), 'the result without a debugger'), 'result')
      const two = await g.attach([[g.Order, [lineOf(g.Order, 'stop: after the wait')]]])
      const again = madeUp(), stopped = await g.runToStop(two, 'order', again.input)
      standsAt(stopped.stop, g.Order, 'stop: after the wait', runAsync)
      holds(stopped.stop, { product: text(again.product), price: String(again.price) })
      same(`${again.count} ${again.product}: ${again.price}`, await stopped.finish(), 'result')
    })
  } },

  changed: { async steps(g, add) {
    await g.load('prices', 'Prices', g.Prices)
    await g.load('old', 'Order', g.Order, { buildsOn: ['prices'] })
    const one = await g.attach([[g.Order, [lineOf(g.Order, 'stop: before the wait')]]])
    const old = madeUp()
    const first = await g.runToStop(one, 'old', old.input)
    standsAt(first.stop, g.Order, 'stop: before the wait', runAsync)
    await first.finish()
    const oldLine = lineOf(g.Order, 'stop: after the wait'), oldText = change(g.Order)
    await g.load('new', 'Order', g.Order, { buildsOn: ['prices'] })

    await add('stops in the changed code that was loaded into the same process, and shows the changed source', async () => {
      const lines = ['stop: before the wait', 'stop: after the wait'].map(words => lineOf(g.Order, words))
      same(oldLine + 2, lines[1], 'the line moved')
      await one.breakpoints(g.Order, lines)
      const made = madeUp(), discount = made.count * 3, known = { product: text(made.product), count: String(made.count), discount: String(discount) }
      const run = await g.runToStop(one, 'new', made.input)
      standsAt(run.stop, g.Order, 'stop: before the wait', runAsync)
      holds(run.stop, known)
      const after = await run.go()
      standsAt(after, g.Order, 'stop: after the wait', runAsync)
      holds(after, { ...known, price: String(made.price - discount) })
      same(`${made.count} ${made.product}: ${made.price - discount}`, await run.finish(), 'result')
    })
    await add('the old code beside it does not stop at lines of the changed file', async () => {
      const made = madeUp()
      same(`${made.count} ${made.product}: ${made.price}`, await within(g.target.run('old', made.input), 'the result of the old code'), 'result')
      same([], one.seen('stopped'), 'stops')
    })
    await add('a stop in the old code tells by the hash that the file has changed since', async () => {
      await one.breakpoints(g.Order, [oldLine], [{ algorithm: 'SHA256', checksum: hashOf(oldText) }])
      const made = madeUp(), run = await g.runToStop(one, 'old', made.input), [frame] = run.stop.frames
      same([oldLine, hashOf(oldText)], [frame.line, frame.source.checksums?.[0]?.checksum], 'line and hash')
      same(false, hashOf(readFileSync(g.Order)) === hashOf(oldText), 'the file has the old hash')
      holds(run.stop, { product: text(made.product), price: String(made.price) })
      await run.finish()
    })
  } },

  twice: { async steps(g, add) {
    // The usual reason for the same source in two versions: the extension below was changed.
    await g.load('prices', 'Prices', g.Prices)
    const stopsIn = async (one, ids, file) => {
      const stopped = []
      for (const id of ids) {
        const made = madeUp(), result = g.target.run(id, made.input).then(said => ({ said }))
        const stop = await within(Promise.race([result, one.stopped()]), 'a stop or the result')
        if (stop.said === undefined) {
          stopped.push(id)
          same(lineOf(file(id), 'stop: after the wait'), stop.frames[0].line, 'line')
          same([file(id), hashOf(readFileSync(file(id)))], [stop.frames[0].source?.path, stop.frames[0].source?.checksums?.[0]?.checksum], 'file and hash')
          await one.ask('continue', { threadId: stop.threadId })
        }
        same(`${made.count} ${made.product}: ${made.price}`, (await within(result, 'the result')).said, 'result')
      }
      return stopped
    }
    await add('one breakpoint stops in only one of two versions that were compiled from the same file', async () => {
      await g.load('one', 'Order', g.Order, { buildsOn: ['prices'] })
      await g.load('two', 'Order', g.Order, { buildsOn: ['prices'] })
      const one = await g.attach([[g.Order, [lineOf(g.Order, 'stop: after the wait')]]])
      const stopped = await stopsIn(one, ['one', 'two'], () => g.Order)
      same(1, stopped.length, 'versions that stopped')
      await one.detach()
      return `of the versions one and two it stopped in ${stopped}`
    })
    await add('with a copy of the source for each compile, both versions stop, also if the breakpoint was there before the code', async () => {
      const copies = Object.fromEntries(['three', 'four'].map(id => {
        const file = join(g.folder, `source-${id}`, 'Order.cs')
        mkdirSync(dirname(file))
        copyFileSync(g.Order, file)
        return [id, file]
      }))
      const one = await g.attach([])
      for (const [id, file] of Object.entries(copies)) {
        // Without the hash, because DNCDbg takes a file with the same hash for the same one, whatever its path.
        const [breakpoint] = await one.breakpoints(file, [lineOf(file, 'stop: after the wait')], [])
        same(false, breakpoint.verified, 'the breakpoint has found code before there is any')
        await g.load(id, 'Order', file, { buildsOn: ['prices'] })
      }
      same(['three', 'four'], await stopsIn(one, ['three', 'four'], id => copies[id]), 'versions that stopped')
    })
  } },

  optimized: { async steps(g, add) {
    await g.load('prices', 'Prices', g.Prices, { optimized: true })
    await g.load('before', 'Order', g.Order, { buildsOn: ['prices'], optimized: true })
    const one = await g.attach([[g.Order, [lineOf(g.Order, 'stop: after the wait')]]], { suppressJITOptimizations: true })
    await add('optimized code that was loaded before the debugger came does not stop, and the debugger warns', async () => {
      const made = madeUp()
      same(`${made.count} ${made.product}: ${made.price}`, await within(g.target.run('before', made.input), 'the result'), 'result')
      same([], one.seen('stopped'), 'stops')
      const warning = one.seen('output').find(({ output }) => output.includes('Release build of Order.dll'))
      if (!warning) throw new Error('there is no warning')
      return warning.output.trim()
    })
    await add('optimized code that is loaded while the debugger is there stops, if the debugger may turn the optimization off', async () => {
      await one.breakpoints(g.Order, [])
      const file = join(g.folder, 'while', 'Order.cs')
      mkdirSync(dirname(file))
      copyFileSync(g.Order, file)
      await one.breakpoints(file, [lineOf(file, 'stop: after the wait')], [])
      await g.load('while', 'Order', file, { buildsOn: ['prices'], optimized: true })
      const made = madeUp(), run = await g.runToStop(one, 'while', made.input)
      standsAt(run.stop, file, 'stop: after the wait', runAsync)
      holds(run.stop, { product: text(made.product), count: String(made.count), price: String(made.price) })
      same(`${made.count} ${made.product}: ${made.price}`, await run.finish(), 'result')
    })
  } }
}

// --- Run them ---

const refused = { name: 'a debugger file with another hash is refused', passed: false }
try { checked(Buffer.from('something else'), { name: 'dncdbg.zip', sha256: hashOf('the right one') }) } catch (error) { Object.assign(refused, { passed: error.message.includes('was not unpacked'), detail: error.message }) }

const program = await fetchDebugger()
console.log(`${execFileSync(program, ['--version'], { encoding: 'utf8' }).trim()}, ${cpus()[0].model.trim()}, ${cpus().length} processors, ${Math.round(totalmem() / 2 ** 30)} GB memory`)
// 1 means that a process may only look into its own children. The debugger here is not a parent of the process.
const scope = '/proc/sys/kernel/yama/ptrace_scope'
if (existsSync(scope)) console.log(`ptrace_scope is ${readFileSync(scope, 'utf8').trim()}`)
buildHost()
finish([refused, ...await runGroups(program, groups)])
