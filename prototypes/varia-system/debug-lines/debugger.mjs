// A small client for the Debug Adapter Protocol, which DNCDbg and other debuggers speak over standard input and output.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const hashOf = bytes => createHash('sha256').update(bytes).digest('hex')

const patience = 60_000

/** How long things took, in milliseconds. */
export const times = { attach: [], step: [] }

/** Resolves with the promise, or fails with what was waited for. A debugger that never stops ends here. */
export async function within(promise, what, limit = patience) {
  let timer
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`${what} did not come within ${limit / 1000} seconds`)), limit) })
  try { return await Promise.race([promise, late]) } finally { clearTimeout(timer) }
}

export class Debugger {
  #child
  #next = 1
  #open = new Map()
  #events = []
  #waiting = []
  #buffer = Buffer.alloc(0)
  #ended
  #attachedAt = 0

  constructor(program) {
    // Its own limit for an attach is 5 seconds, which is short for a busy machine.
    this.#child = spawn(program, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, DNCDBG_STARTUP_TIMEOUT: '50000' } })
    this.errors = ''
    this.#child.stderr.on('data', data => { this.errors += data })
    this.#child.stdin.on('error', () => {})
    this.#child.stdout.on('data', data => this.#read(data))
    this.exited = new Promise(done => {
      const end = why => {
        this.#ended = new Error(`the debugger ended (${why}) ${this.errors.trim()}`.trim())
        for (const { fail } of [...this.#open.values(), ...this.#waiting]) fail(this.#ended)
        done()
      }
      this.#child.once('error', error => end(error.message))
      this.#child.once('close', (code, signal) => end(signal ?? code))
    })
  }

  #read(data) {
    this.#buffer = Buffer.concat([this.#buffer, data])
    for (;;) {
      const head = this.#buffer.indexOf('\r\n\r\n')
      if (head < 0) return
      const length = Number(/Content-Length: (\d+)/i.exec(this.#buffer.toString('ascii', 0, head))[1])
      if (this.#buffer.length < head + 4 + length) return
      const message = JSON.parse(this.#buffer.toString('utf8', head + 4, head + 4 + length))
      this.#buffer = this.#buffer.subarray(head + 4 + length)
      if (message.type === 'response') {
        const { done, fail } = this.#open.get(message.request_seq) ?? {}
        this.#open.delete(message.request_seq)
        if (message.success) done?.(message.body ?? {})
        else fail?.(new Error(`${message.command}: ${message.body?.error?.format ?? message.message ?? 'refused'}`))
      } else if (message.type === 'event') {
        const index = this.#waiting.findIndex(({ matches }) => matches(message))
        if (index < 0) this.#events.push(message)
        else this.#waiting.splice(index, 1)[0].done(message.body ?? {})
      }
    }
  }

  ask(command, args = {}) {
    const seq = this.#next++
    if (this.#ended) return Promise.reject(this.#ended)
    const answer = new Promise((done, fail) => { this.#open.set(seq, { done, fail }) })
    const text = Buffer.from(JSON.stringify({ seq, type: 'request', command, arguments: args }))
    this.#child.stdin.write(`Content-Length: ${text.length}\r\n\r\n`)
    this.#child.stdin.write(text)
    return within(answer, `the answer to ${command}`)
  }

  /** The next event with this name that nobody has taken yet. */
  event(name, matches = () => true, limit = patience) {
    const wanted = message => message.event === name && matches(message.body ?? {})
    const index = this.#events.findIndex(wanted)
    if (index >= 0) return Promise.resolve(this.#events.splice(index, 1)[0].body ?? {})
    if (this.#ended) return Promise.reject(this.#ended)
    const entry = { matches: wanted }
    const came = new Promise((done, fail) => { Object.assign(entry, { done, fail }); this.#waiting.push(entry) })
    return within(came, `the event ${name}`, limit).finally(() => { this.#waiting = this.#waiting.filter(item => item !== entry) })
  }

  /** All events with this name that came and nobody has taken. They stay. */
  seen(name) { return this.#events.filter(message => message.event === name).map(message => message.body ?? {}) }

  async attach(processId, breakpoints, options = {}) {
    this.can = await this.ask('initialize', { clientID: 'varia-proof', adapterID: 'coreclr', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true })
    const begin = performance.now(), attached = this.ask('attach', { processId, ...options })
    // Its failure is better to read than an event that never comes.
    await Promise.race([this.event('initialized'), attached.then(() => new Promise(() => {}))])
    const answers = []
    for (const [file, lines] of breakpoints) answers.push(await this.breakpoints(file, lines))
    await this.ask('configurationDone')
    await attached
    this.#attachedAt = performance.now()
    times.attach.push(this.#attachedAt - begin)
    return answers
  }

  async breakpoints(path, lines, checksums = [{ algorithm: 'SHA256', checksum: hashOf(readFileSync(path)) }]) {
    await this.ask('setBreakpoints', { source: { path }, breakpoints: [] })
    if (!lines.length) return []
    return (await this.ask('setBreakpoints', { source: { path, checksums }, breakpoints: lines.map(line => ({ line })) })).breakpoints
  }

  /** Where it stands, once it has stopped: the reason, the call stack, and the local variables of the first frame. */
  async stopped(limit) {
    const { reason, threadId, description, text } = await this.event('stopped', undefined, limit)
    const { stackFrames } = await this.ask('stackTrace', { threadId, startFrame: 0, levels: 50 })
    return { reason, text: text ?? description, threadId, frames: stackFrames, locals: await this.locals(stackFrames[0]) }
  }

  async locals(frame) {
    const { scopes } = await this.ask('scopes', { frameId: frame.id })
    const values = {}
    for (const scope of scopes) for (const variable of (await this.ask('variables', { variablesReference: scope.variablesReference })).variables) values[variable.name] = variable.value
    return values
  }

  /** Leaves the process, which goes on. */
  async detach() {
    // On a Mac, a debugger that leaves less than about 300 ms after it came keeps the names of its semaphores behind. No
    // other debugger can attach to that process then. ANSWER.md has the numbers. Nothing tells when it is safe.
    if (process.platform === 'darwin') await new Promise(done => setTimeout(done, Math.max(0, this.#attachedAt + 2000 - performance.now())))
    await this.ask('disconnect', { terminateDebuggee: false })
    // The answer says that the process is free. DNCDbg sometimes stays on after it.
    await within(this.exited, 'the end of the debugger', 5000).catch(() => { console.log('The debugger did not end by itself after it had left the process.'); this.kill() })
  }

  kill() { this.#child.kill('SIGKILL') }
}
