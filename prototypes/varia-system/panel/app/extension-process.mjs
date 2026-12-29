// Runs the code of one extension in a process of its own. The process starts with the first question and is ended when
// an answer takes too long, when it says too much, or when it had nothing to do for a while.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const longestAnswer = 8 * 1024 * 1024
const gone = { ok: false, why: 'gone', message: 'The extension is not installed here, so its lists are not available.' }

export class ExtensionProcess {
  #host; #file; #seconds; #idleSeconds; #child; #idle; #waiting = new Map()
  /** How often a process was started. */
  starts = 0
  constructor({ host, file, seconds = 20, idleSeconds = 60 }) { this.#host = host; this.#file = file; this.#seconds = seconds; this.#idleSeconds = idleSeconds }

  get running() { return this.#child !== undefined }

  ask(question) {
    if (!existsSync(this.#file)) return Promise.resolve(gone)
    return new Promise(done => {
      this.#waiting.set(question.id, { question, done, left: false, timer: setTimeout(() => this.#late(question.id), this.#seconds * 1000) })
      this.#send(question)
    })
  }
  /** Nobody waits for the answer any more. The code may still hang, so its time goes on. */
  cancel(id) {
    const waiting = this.#waiting.get(id)
    if (!waiting || waiting.left) return
    waiting.left = true
    this.#send({ id, cancel: true })
    waiting.done({ ok: false, why: 'stopped', message: 'The question was taken back.' })
  }
  stop() { if (this.#child) this.#end(this.#child, 'The window was closed.') }

  #send(message) {
    clearTimeout(this.#idle)
    this.#child ??= this.#start()
    this.#child.stdin.write(JSON.stringify(message) + '\n')
  }
  #answer(id, answer) {
    const waiting = this.#waiting.get(id)
    if (!waiting) return
    clearTimeout(waiting.timer)
    this.#waiting.delete(id)
    if (!this.#waiting.size) this.#rest()
    waiting.done(answer)
  }
  #late(id) {
    if (!this.#waiting.get(id).left) { this.#end(this.#child, `The extension did not answer within ${this.#seconds} seconds and was stopped.`); return }
    // Only a list that is closed already hangs. The others did nothing wrong, so a new process is asked for them.
    this.#child.kill('SIGKILL')
    this.#child = undefined
    for (const [other, { left }] of [...this.#waiting]) if (left) this.#answer(other)
    for (const { question } of this.#waiting.values()) this.#send(question)
  }
  #rest() { clearTimeout(this.#idle); this.#idle = setTimeout(() => this.stop(), this.#idleSeconds * 1000); this.#idle.unref() }
  #start() {
    this.starts++
    // It gets what .NET and the sign-in of Windows need, and none of the other values of this process.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|home|user|username|userdomain|userprofile|systemroot|systemdrive|windir|temp|tmp|tmpdir|appdata|localappdata|programfiles|programdata|dotnet_root.*|lang|lc_.*)$/i.test(name)))
    const child = spawn('dotnet', [this.#host, this.#file], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const decoder = new StringDecoder('utf8')
    let text = ''
    child.stdout.on('data', data => {
      text += decoder.write(data)
      for (let end; (end = text.indexOf('\n')) >= 0; text = text.slice(end + 1)) {
        let said
        try { said = JSON.parse(text.slice(0, end)) } catch {}
        if (!Number.isInteger(said?.id)) { this.#end(child, 'The extension sent something that is not an answer and was stopped.'); return }
        const { id, result, error } = said
        this.#answer(id, error === undefined ? { ok: true, result } : { ok: false, why: 'failed', message: String(error) })
      }
      if (text.length > longestAnswer) this.#end(child, 'The extension sent more than fits and was stopped.')
    })
    // The process may end while a question is on its way. Its exit says so.
    child.stdin.on('error', () => {})
    child.on('error', () => this.#end(child, 'The process of the extension did not start. Is .NET installed?'))
    child.on('exit', () => this.#end(child, 'The process of the extension ended without an answer.'))
    return child
  }
  #end(child, message) {
    // It may hang, so it is not asked.
    child.kill('SIGKILL')
    if (this.#child !== child) return
    this.#child = undefined
    for (const id of [...this.#waiting.keys()]) this.#answer(id, { ok: false, why: 'stopped', message })
    clearTimeout(this.#idle)
  }
}
