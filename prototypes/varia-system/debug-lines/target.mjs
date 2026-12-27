// The process that the debugger attaches to. The proof starts it and ends it.
import { execFileSync, spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { within } from './debugger.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const hostFile = join(here, 'host', 'bin', 'Debug', 'net11.0', 'Varia.Proof.DebugLines.Host.dll')

export function buildHost() {
  execFileSync('dotnet', ['build', 'host', '--nologo', '-v', 'quiet', '-clp:ErrorsOnly'], { cwd: here, stdio: ['ignore', 'inherit', 'inherit'] })
}

export class Target {
  #child
  #next = 1
  #open = new Map()

  static async start(program = 'dotnet', args = [hostFile]) {
    const target = new Target()
    let ready
    const first = new Promise((done, fail) => { ready = { done, fail } })
    target.#open.set(0, ready)
    target.#child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let errors = ''
    target.#child.stderr.on('data', data => { errors += data })
    target.#child.stdin.on('error', () => {})
    target.ended = false
    target.exited = new Promise(done => {
      const end = why => {
        target.ended = true
        for (const { fail } of target.#open.values()) fail(new Error(`the process ended (${why}) ${errors.trim()}`.trim()))
        done()
      }
      target.#child.once('error', error => end(error.message))
      target.#child.once('close', (code, signal) => end(signal ?? code))
    })
    createInterface({ input: target.#child.stdout }).on('line', line => {
      const { number, text, error } = JSON.parse(line)
      const { done, fail } = target.#open.get(number)
      target.#open.delete(number)
      if (error === undefined) done(text)
      else fail(new Error(error))
    })
    try { target.processId = Number(await within(first, 'the start of the process')) } catch (error) { await target.end(); throw error }
    return target
  }

  #ask(order) {
    const number = this.#next++
    const answer = new Promise((done, fail) => { this.#open.set(number, { done, fail }) })
    // Whoever waits for it later still sees the error.
    answer.catch(() => {})
    this.#child.stdin.write(`${JSON.stringify({ number, ...order })}\n`)
    return answer
  }

  load(id, name, source, folder, more = {}) { return within(this.#ask({ do: 'load', id, name, source, folder, ...more }), `the compiled ${name}`, 180_000) }
  /** The promise of the result. It does not come while the run is paused. */
  run(id, input) { return this.#ask({ do: 'run', id, input }) }

  async end() {
    this.#child.kill('SIGKILL')
    await this.exited
  }
}
