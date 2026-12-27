// What the scripted sessions share: a process with its own copy of the samples, and what a stop must look like.
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Debugger, hashOf, times, within } from './debugger.mjs'
import { Target } from './target.mjs'

const here = dirname(fileURLToPath(import.meta.url))

export function same(expected, found, what) {
  const [a, b] = [expected, found].map(value => JSON.stringify(value))
  if (a !== b) throw new Error(`${what}: expected ${a}, found ${b}`)
}

/** New each time, so that no right value can come from an earlier run or from the source. */
export function madeUp() {
  const product = 'x'.repeat(3 + Math.floor(Math.random() * 20)), count = 2 + Math.floor(Math.random() * 90)
  return { product, count, price: product.length * 100 * count, input: `${product} ${count}` }
}

export const lineOf = (file, words) => {
  const found = readFileSync(file, 'utf8').split('\n').flatMap((line, index) => line.includes(words) ? [index + 1] : [])
  if (found.length !== 1) throw new Error(`${found.length} lines of ${basename(file)} have "${words}"`)
  return found[0]
}

/** It stands at the line with these words, in the file that is on the disk now, and this is what the debugger names. */
export function standsAt(stop, file, words, method) {
  const [frame] = stop.frames
  same(method, frame.name, 'method')
  same(file, frame.source?.path, 'file')
  same(hashOf(readFileSync(file)), frame.source.checksums?.[0]?.checksum, 'hash of the compiled source')
  same(lineOf(file, words), frame.line, `line of "${words}" in ${basename(file)}`)
}

export const holds = (stop, values) => same(values, Object.fromEntries(Object.keys(values).map(name => [name, stop.locals[name]])), 'local variables')
export const text = value => `"${value}"`

export const runAsync = 'Samples.Order.RunAsync(string input)', priceOf = 'Samples.Prices.Of(string product, int count)'

export async function group(program, work, host) {
  const folder = mkdtempSync(join(work, 'group-'))
  const files = Object.fromEntries(['Prices', 'Order'].map(name => {
    const file = join(folder, `${name}.cs`)
    copyFileSync(join(here, 'samples', `${name}.cs`), file)
    return [name, file]
  }))
  const target = await Target.start(...host ?? [])
  const debuggers = []
  let loads = 0
  return {
    ...files, folder, target,
    load(id, name, source, more) { return target.load(id, name, source, join(folder, `${id}-${++loads}`), more) },
    async attach(breakpoints, options) {
      const one = new Debugger(program)
      debuggers.push(one)
      await one.attach(target.processId, breakpoints, options)
      return one
    },
    /** Starts a run that a breakpoint must stop. `finish` lets it go on and gives its result. */
    async runToStop(one, id, input) {
      const state = { over: false }
      const result = target.run(id, input).finally(() => { state.over = true })
      result.catch(() => {})
      const stop = await one.stopped()
      same(false, state.over, 'the run is over')
      return {
        stop,
        async move(command) {
          const begin = performance.now()
          await one.ask(command, { threadId: stop.threadId })
          const next = await one.stopped()
          times.step.push(performance.now() - begin)
          return next
        },
        async go() { await one.ask('continue', { threadId: stop.threadId }); return one.stopped() },
        async finish() {
          await one.ask('continue', { threadId: stop.threadId })
          const said = await within(result, 'the result')
          same([], one.seen('stopped'), 'stops that nobody asked for')
          return said
        }
      }
    },
    async end() {
      for (const one of debuggers) one.kill()
      await target.end()
    }
  }
}

/** Changes the file as an author would: other lines, another result, and a new local variable. */
export function change(file) {
  const before = readFileSync(file, 'utf8'), call = 'int price = Prices.Of(product, count);'
  const after = before.replace(`        ${call}`, `        // Regular customers pay less.\n        int discount = count * 3;\n        ${call.replace(';', ' - discount;')}`)
  if (after === before) throw new Error('nothing was changed')
  writeFileSync(file, after)
  return before
}

/**
 * Runs the groups side by side and returns their cases. A group has `steps`, which get `add` to run one case, and may have a
 * `host`: another program and its arguments.
 */
export async function runGroups(program, groups) {
  const cases = [], work = mkdtempSync(join(realpathSync.native(tmpdir()), 'varia-debug-lines-'))
  const add = async (name, check) => {
    try { cases.push({ name, passed: true, detail: await check() || undefined }) } catch (error) { cases.push({ name, passed: false, detail: error.message }) }
  }
  try {
    await Promise.all(Object.entries(groups).map(async ([name, { host, steps }]) => {
      let g
      try {
        g = await group(program, work, host)
        await steps(g, add)
      } catch (error) { cases.push({ name: `the group ${name} gets to its end`, passed: false, detail: error.message }) } finally { await g?.end() }
    }))
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
  return cases
}

export function finish(cases) {
  for (const [what, all] of Object.entries(times)) if (all.length) {
    const sorted = all.toSorted((a, b) => a - b).map(Math.round)
    console.log(`Time for one ${what}, ${sorted.length} times: middle ${sorted[sorted.length >> 1]} ms, worst ${sorted.at(-1)} ms`)
  }
  if (process.env.VARIA_PROOF_CASES) writeFileSync(process.env.VARIA_PROOF_CASES, JSON.stringify(cases))
  else for (const { name, passed, detail } of cases) console.log(`${passed ? 'passed' : 'FAILED'}: ${name}${detail ? ` (${detail})` : ''}`)
}
