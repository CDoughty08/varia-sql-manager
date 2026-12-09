import { type spawn as spawnProcess } from 'node:child_process'
import { z } from 'zod'
import { FrameKind, FrameParser, ProtocolError, encodeFrame, type ParsedFrame } from '../../shared/ipc/wire/frames'
import { decodeControl, encodeControl, encodeSensitiveControl } from '../../shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION, cancelReasons, limits as wire, type CancelReason } from '../../shared/ipc/wire/protocol'
import {
  ssisHostErrorCodes,
  ssisHostMethodPolicies,
  ssisHostMethods,
  type SsisHostErrorCode,
  type SsisHostLossReason,
  type SsisHostMethod
} from '../../shared/ssis-host/methods'
import { systemClock, type Clock } from '../backend/connection'
import { SsisHostError, ssisHostFailureMessage, ssisHostSentences } from './errors'
import type { SsisHostSpawnSpec } from './spawn-spec'
import { StdioProtocolTransport, type ProtocolStreamTransport } from './transport'

export interface SsisHostConnectionLimits {
  helloMs: number
  pingMs: number
  requestBody: number
  responseBody: number
  pending: number
  stdinBytes: number
  containedViolations: number
  abandoned: number
}

export const ssisHostConnectionLimits: SsisHostConnectionLimits = {
  helloMs: wire.timers.helloMs,
  pingMs: wire.timers.pingMs,
  requestBody: wire.requestBody,
  responseBody: wire.responseBody,
  pending: 64,
  stdinBytes: wire.pending.stdinBytes,
  containedViolations: 8,
  abandoned: wire.registries.abandonedRequests
}

export interface SsisHostConnectionDeps {
  spawn?: typeof spawnProcess
  clock?: Clock
  limits?: Partial<SsisHostConnectionLimits>
  trace?: (line: string) => void
  appVersion?: string
  yieldTurn?: (callback: () => void) => void
  /** Provider-scoped minimum methods required in HELLO (defaults to full `ssisHostMethods`). */
  requiredMethods?: readonly SsisHostMethod[]
}

export interface SsisHostLoss {
  readonly reason: SsisHostLossReason
  readonly detail: string
  readonly exitCode?: number | null
  readonly signal?: string | null
}

export interface SsisHostSendOptions {
  deadlineMs: number
  backstopMs?: number
  onEvent?: (event: unknown, bytes: number) => boolean | void
  sensitive?: boolean
}

const ssisHostHelloSchema = z.object({
  version: z.number().int(),
  generation: z.number().int(),
  pid: z.number().int().min(1),
  runtime: z.string().max(256),
  platform: z.string().max(512),
  arch: z.string().max(16),
  maxFrameBytes: z.number().int(),
  methods: z.array(z.string().max(64)).max(256)
})
export type SsisHostHello = z.infer<typeof ssisHostHelloSchema>

const errorSchema = z.object({
  code: z.string().max(64),
  message: z.string().max(wire.messages.errorCharacters)
}).strict()

const goAwaySchema = z.object({
  code: z.string().max(64),
  message: z.string().max(wire.messages.errorCharacters),
  versions: z.tuple([z.number().int(), z.number().int()]).optional()
}).strict()

const knownCodes: ReadonlySet<string> = new Set(ssisHostErrorCodes)
const frameNames = Object.fromEntries(Object.entries(FrameKind).map(([name, kind]) => [kind, name])) as Record<number, string>
const stderrRing = { lines: wire.registries.stderrLines, characters: wire.registries.stderrCharacters }

function clip(line: string): string {
  if (line.length <= stderrRing.characters) return line
  const cut = line.slice(0, stderrRing.characters)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

function decoded(body: Uint8Array): { value: unknown } | undefined {
  try { return { value: decodeControl(body) } } catch { return undefined }
}

interface Pending {
  readonly id: number
  readonly method: SsisHostMethod
  readonly sensitiveResponse: boolean
  readonly sensitiveEvents: boolean
  readonly resolve: (value: unknown) => void
  readonly reject: (error: SsisHostError) => void
  readonly onEvent?: (event: unknown, bytes: number) => boolean | void
  timer?: unknown
}

function isProtocolTransport(value: SsisHostSpawnSpec | ProtocolStreamTransport): value is ProtocolStreamTransport {
  return 'write' in value && typeof value.write === 'function' && 'onData' in value && typeof value.onData === 'function'
}

/** One Protocol v2 connection over either local stdio (`Varia.SsisHost.exe`) or remote HTTP/2 mTLS (`Varia.SsisRemoteHost`). Never retries or re-sends requests. */
export class SsisHostConnection {
  readonly generation: number
  readonly startedAt: number
  readonly ready: Promise<SsisHostHello>
  lateFrames = 0

  private readonly transport: ProtocolStreamTransport
  private readonly requiredMethods: readonly SsisHostMethod[]
  private readonly clock: Clock
  private readonly limits: SsisHostConnectionLimits
  private readonly trace: ((line: string) => void) | undefined
  private readonly yieldTurn: (callback: () => void) => void
  private readonly parser: FrameParser
  private readonly pending = new Map<number, Pending>()
  private readonly abandoned = new Set<number>()
  private readonly sensitiveResponseIds = new Set<number>()
  private readonly sensitiveEventIds = new Set<number>()
  private readonly lossListeners: ((loss: SsisHostLoss) => void)[] = []
  private readonly queue: { frame: Uint8Array; sensitive: boolean; id?: number }[] = []
  private readonly exited: Promise<void>
  private readonly packaged: boolean
  private readonly stderrLines: string[] = []
  private stderrPartial = ''
  private queuedBytes = 0
  private hello: SsisHostHello | undefined
  private loss: SsisHostLoss | undefined
  private nextId = 1
  private violations = 0
  private nonce = 0
  private lastFrameAt: number
  private helloTimer: unknown
  private pingTimer: unknown
  private resolveReady!: (hello: SsisHostHello) => void
  private rejectReady!: (loss: SsisHostLoss) => void

  constructor(specOrTransport: SsisHostSpawnSpec | ProtocolStreamTransport, generation: number, deps: SsisHostConnectionDeps = {}) {
    this.generation = generation
    this.clock = deps.clock ?? systemClock
    this.limits = { ...ssisHostConnectionLimits, ...deps.limits }
    this.trace = deps.trace
    this.yieldTurn = deps.yieldTurn ?? (callback => { setImmediate(callback) })
    this.requiredMethods = deps.requiredMethods ?? ssisHostMethods
    this.parser = new FrameParser({ maxBody: this.limits.responseBody, direction: 'toMain' })
    this.transport = isProtocolTransport(specOrTransport)
      ? specOrTransport
      : new StdioProtocolTransport(specOrTransport, deps.spawn)
    this.packaged = this.transport.packaged
    this.startedAt = this.lastFrameAt = this.clock.now()
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject })
    this.ready.catch(() => {})
    this.exited = this.transport.closed

    this.transport.onClose(info => this.lose(info))
    this.transport.onData(chunk => this.receive(chunk))
    this.transport.onEnd(() => {
      try { this.parser.end() } catch (error) { this.violation(error) }
    })
    this.transport.onStderr(text => this.collect(text))

    this.helloTimer = this.clock.setTimeout(() => this.lose({ reason: 'helloTimeout', detail: 'no HELLO within ' + this.limits.helloMs + ' ms' }), this.limits.helloMs)
    this.writeNow(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
      versions: [PROTOCOL_VERSION, PROTOCOL_VERSION],
      generation,
      maxFrameBytes: this.limits.responseBody,
      app: deps.appVersion ?? '0.1.0'
    })), false)
  }

  get pid(): number | undefined { return this.transport.pid }
  get isReady(): boolean { return !!this.hello && !this.loss }
  get lost(): SsisHostLoss | undefined { return this.loss }
  get pendingCount(): number { return this.pending.size }
  get info(): SsisHostHello | undefined { return this.hello }
  get closed(): Promise<void> { return this.exited }
  get stderr(): readonly string[] { return (this.stderrPartial ? [...this.stderrLines, this.stderrPartial] : this.stderrLines).slice(-stderrRing.lines) }
  get silentMs(): number { return this.clock.now() - this.lastFrameAt }

  hasPendingMethod(method: SsisHostMethod): boolean {
    for (const pending of this.pending.values()) {
      if (pending.method === method) return true
    }
    return false
  }

  hasActiveExecution(): boolean {
    return this.hasPendingMethod('ssisHost.exec.run')
  }

  hasActiveBandOperation(): boolean {
    return this.hasPendingMethod('ssisHost.exec.run') || this.hasPendingMethod('ssisHost.winforms.open')
  }

  isMethodSupported(method: string): boolean {
    return this.hello ? this.hello.methods.includes(method) : false
  }

  onLoss(listener: (loss: SsisHostLoss) => void): void {
    if (this.loss) { const loss = this.loss; queueMicrotask(() => listener(loss)) }
    else this.lossListeners.push(listener)
  }

  send(method: SsisHostMethod, params: unknown, o: SsisHostSendOptions): { id: number; done: Promise<unknown> } {
    const policy = ssisHostMethodPolicies[method]
    return this.sendInternal(method, params, {
      ...o,
      sensitive: o.sensitive ?? policy.sensitive === true,
      sensitiveResponse: policy.sensitiveResponse === true,
      sensitiveEvents: policy.sensitiveEvents === true
    })
  }

  /** Sends a runner-internal Protocol v2 callback RPC (such as `ssisHost.exec.hybridLeafComplete`) without polluting `ssisHostMethods`. */
  sendRunnerCallback(
    method: 'ssisHost.exec.hybridLeafComplete',
    params: unknown,
    o: SsisHostSendOptions
  ): { id: number; done: Promise<unknown> } {
    return this.sendInternal(method, params, {
      ...o,
      sensitive: o.sensitive ?? true,
      sensitiveResponse: false,
      sensitiveEvents: false
    })
  }

  private sendInternal(
    method: string,
    params: unknown,
    o: SsisHostSendOptions & { sensitive: boolean; sensitiveResponse: boolean; sensitiveEvents: boolean }
  ): { id: number; done: Promise<unknown> } {
    const refuse = (code: SsisHostErrorCode, message: string) => ({ id: 0, done: Promise.reject(new SsisHostError(code, message)) })
    if (this.loss) return refuse('HOST_LOST', ssisHostSentences.lost)
    if (this.pending.size >= this.limits.pending) return refuse('TOO_MANY_REQUESTS', ssisHostSentences.tooMany)
    if (this.nextId > wire.ids.maxRequestId) {
      this.lose({ reason: 'protocol', detail: 'request ids exhausted' })
      return refuse('HOST_LOST', ssisHostSentences.lost)
    }

    const sensitive = o.sensitive
    const envelope = { method, params }
    let body: Uint8Array
    try { body = sensitive ? encodeSensitiveControl(envelope) : encodeControl(envelope) }
    catch { return refuse('INVALID_REQUEST', 'The request could not be encoded for the Windows SSIS host.') }

    if (body.length > this.limits.requestBody) {
      if (sensitive) body.fill(0)
      return refuse('TOO_LARGE', ssisHostSentences.tooLarge)
    }

    const id = this.nextId
    const frame = encodeFrame(FrameKind.REQUEST, id, o.deadlineMs, body)
    if (sensitive) body.fill(0)
    if (this.transport.writableLength + this.queuedBytes + frame.length > this.limits.stdinBytes) {
      if (sensitive) frame.fill(0)
      return refuse('TOO_MANY_REQUESTS', ssisHostSentences.tooMany)
    }

    this.nextId++
    let resolve!: (value: unknown) => void
    let reject!: (error: SsisHostError) => void
    const done = new Promise<unknown>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
    const pending: Pending = {
      id,
      method: method as SsisHostMethod,
      sensitiveResponse: o.sensitiveResponse,
      sensitiveEvents: o.sensitiveEvents,
      resolve,
      reject,
      onEvent: o.onEvent
    }
    this.pending.set(id, pending)
    if (pending.sensitiveResponse) this.sensitiveResponseIds.add(id)
    if (pending.sensitiveEvents) this.sensitiveEventIds.add(id)
    const backstopMs = o.backstopMs ?? 0
    if (backstopMs > 0) pending.timer = this.clock.setTimeout(() => this.backstop(pending, backstopMs), backstopMs)
    this.write(frame, sensitive, id)
    return { id, done }
  }

  cancel(id: number, reason: CancelReason): void {
    if (this.pending.has(id)) this.write(encodeFrame(FrameKind.CANCEL, id, reason), false)
  }

  async close(graceMs: number = wire.timers.stopGraceMs, error?: SsisHostError): Promise<void> {
    this.lose({ reason: 'closed', detail: 'closed by main' }, error)
    this.transport.end()
    const timeout = (ms: number) => new Promise<'timeout'>(resolve => {
      const handle = this.clock.setTimeout(() => resolve('timeout'), ms)
      void this.exited.then(() => this.clock.clearTimeout(handle))
    })
    if (await Promise.race([this.exited, timeout(graceMs)]) === 'timeout') {
      this.kill()
      await Promise.race([this.exited, timeout(graceMs)])
    }
  }

  private receive(chunk: Uint8Array): void {
    if (this.loss) return
    let frames: ParsedFrame[]
    try { frames = this.parser.push(chunk) } catch (error) { this.violation(error); return }
    this.lastFrameAt = this.clock.now()
    for (const frame of frames) {
      if (this.loss) return
      this.trace?.(`varia-ssishost <- ${frameNames[frame.kind]} id=${frame.id} length=${frame.oversize ? frame.length : frame.body.length}`)
      this.handle(frame)
    }
  }

  private handle(frame: ParsedFrame): void {
    if (frame.kind === FrameKind.GOAWAY) return frame.oversize ? this.fatal('oversized GOAWAY') : this.goAway(frame.body)
    if (!this.hello) return frame.kind === FrameKind.HELLO && !frame.oversize ? this.accept(frame.body) : this.fatal(frameNames[frame.kind] + ' before HELLO')
    switch (frame.kind) {
      case FrameKind.HELLO: return this.fatal('second HELLO')
      case FrameKind.PONG: return
      default: return this.route(frame)
    }
  }

  private route(frame: ParsedFrame): void {
    const id = frame.id
    const pending = this.pending.get(id)
    const zeroSensitive = !frame.oversize && (
      pending?.sensitiveResponse === true
      || this.sensitiveResponseIds.has(id)
      || (frame.kind === FrameKind.EVENT && (pending?.sensitiveEvents === true || this.sensitiveEventIds.has(id)))
    )
    try {
      if (id === 0 || id >= this.nextId) return this.fatal(`${frameNames[frame.kind]} for unissued id ${id}`)
      if (this.abandoned.has(id)) { this.lateFrames++; return }
      if (!pending || frame.oversize) return this.contained(pending)
      if (frame.kind === FrameKind.DATA) return this.contained(pending)

      const body = decoded(frame.body)
      if (!body) return this.contained(pending)
      if (frame.kind === FrameKind.EVENT) {
        if (pending.onEvent?.(body.value, frame.body.length) === false) this.contained(pending)
        return
      }
      const value = body.value
      const keys = value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
      if (keys.length !== 1) return this.contained(pending)
      if (keys[0] === 'result') {
        this.settle(pending)
        this.sensitiveResponseIds.delete(id)
        this.sensitiveEventIds.delete(id)
        pending.resolve((value as { result: unknown }).result)
        return
      }
      const error = keys[0] === 'error' ? errorSchema.safeParse((value as { error: unknown }).error) : undefined
      if (!error?.success) return this.contained(pending)
      this.settle(pending)
      this.sensitiveResponseIds.delete(id)
      this.sensitiveEventIds.delete(id)
      pending.reject(new SsisHostError(knownCodes.has(error.data.code) ? error.data.code as SsisHostErrorCode : 'BACKEND_ERROR', error.data.message))
    } finally {
      if (zeroSensitive) frame.body.fill(0)
    }
  }

  private accept(body: Uint8Array): void {
    const parsed = ssisHostHelloSchema.safeParse(decoded(body)?.value)
    if (!parsed.success) return this.lose({ reason: 'incompatible', detail: 'invalid HELLO' })
    const hello = parsed.data
    if (hello.version !== PROTOCOL_VERSION) return this.lose({ reason: 'incompatible', detail: `protocol ${hello.version}, expected ${PROTOCOL_VERSION}` })
    const missing = this.requiredMethods.filter(method => !hello.methods.includes(method))
    if (missing.length > 0) return this.lose({ reason: 'incompatible', detail: `protocol ${hello.version}; missing: ${missing[0]}` })
    if (hello.generation !== this.generation || hello.maxFrameBytes < wire.requestBody) return this.lose({ reason: 'incompatible', detail: 'invalid HELLO' })
    this.hello = hello
    this.clock.clearTimeout(this.helloTimer)
    for (const queued of this.queue.splice(0)) this.writeNow(queued.frame, queued.sensitive)
    this.queuedBytes = 0
    this.schedulePing()
    this.resolveReady(hello)
  }

  private goAway(body: Uint8Array): void {
    const parsed = goAwaySchema.safeParse(decoded(body)?.value)
    const code = parsed.success ? parsed.data.code : 'invalid GOAWAY'
    if (code === 'PROTOCOL_UNSUPPORTED') {
      const versions = parsed.success ? parsed.data.versions : undefined
      return this.lose({ reason: 'incompatible', detail: `protocol ${versions ? versions[0] + '-' + versions[1] : '?'}, expected ${PROTOCOL_VERSION}` })
    }
    this.lose({ reason: code === 'BACKEND_CRASH' ? 'crash' : 'protocol', detail: 'GOAWAY ' + (knownCodes.has(code) ? code : 'invalid') })
  }

  private violation(error: unknown): void {
    if (error instanceof ProtocolError && error.code === 'LEGACY') this.lose({ reason: 'incompatible', detail: `protocol 1, expected ${PROTOCOL_VERSION}` })
    else this.fatal(error instanceof ProtocolError ? `${error.code} at ${error.offset}` : 'unreadable output')
  }

  private fatal(detail: string): void { this.lose({ reason: 'protocol', detail }) }

  private contained(pending: Pending | undefined): void {
    if (pending) {
      this.settle(pending)
      this.abandon(pending.id)
      if (!this.unqueue(pending.id)) this.write(encodeFrame(FrameKind.CANCEL, pending.id, cancelReasons.consumerGone), false)
      pending.reject(new SsisHostError('STREAM_PROTOCOL', ssisHostSentences.invalid))
    }
    if (++this.violations >= this.limits.containedViolations) this.fatal(this.violations + ' contained violations')
  }

  private backstop(pending: Pending, ms: number): void {
    this.yieldTurn(() => {
      if (this.pending.get(pending.id) !== pending) return
      this.settle(pending)
      this.abandon(pending.id)
      if (!this.unqueue(pending.id)) this.write(encodeFrame(FrameKind.CANCEL, pending.id, cancelReasons.deadline), false)
      pending.reject(new SsisHostError('TIMEOUT', ssisHostSentences.timeout(Math.round(ms / 1000))))
    })
  }

  private settle(pending: Pending): void {
    this.pending.delete(pending.id)
    this.clock.clearTimeout(pending.timer)
  }

  private abandon(id: number): void {
    this.abandoned.add(id)
    if (this.abandoned.size > this.limits.abandoned) {
      const oldest = this.abandoned.values().next().value!
      this.abandoned.delete(oldest)
      this.sensitiveResponseIds.delete(oldest)
      this.sensitiveEventIds.delete(oldest)
    }
  }

  private schedulePing(): void {
    this.pingTimer = this.clock.setTimeout(() => {
      if (this.loss) return
      this.nonce = (this.nonce + 1) >>> 0
      this.write(encodeFrame(FrameKind.PING, 0, this.nonce), false)
      this.schedulePing()
    }, this.limits.pingMs)
  }

  private write(frame: Uint8Array, sensitive: boolean, id?: number): void {
    if (this.loss) { if (sensitive) frame.fill(0); return }
    if (this.hello) { this.writeNow(frame, sensitive); return }
    this.queue.push({ frame, sensitive, id })
    this.queuedBytes += frame.length
  }

  private unqueue(id: number): boolean {
    const index = this.queue.findIndex(queued => queued.id === id)
    if (index < 0) return false
    const [queued] = this.queue.splice(index, 1)
    this.queuedBytes -= queued.frame.length
    if (queued.sensitive) queued.frame.fill(0)
    return true
  }

  private writeNow(frame: Uint8Array, sensitive: boolean): void {
    if (this.transport.writableDestroyed) { if (sensitive) frame.fill(0); return }
    if (this.trace) this.trace(`varia-ssishost -> ${frameNames[frame[2]]} id=${new DataView(frame.buffer, frame.byteOffset).getUint32(8, true)} length=${frame.length - 16}`)
    this.transport.write(frame, sensitive ? () => frame.fill(0) : undefined)
  }

  private collect(text: string): void {
    const lines = (this.stderrPartial + text).split(/\r?\n/)
    this.stderrPartial = clip(lines.pop() ?? '')
    for (const line of lines.slice(-stderrRing.lines)) this.stderrLines.push(clip(line))
    if (this.stderrLines.length > stderrRing.lines) this.stderrLines.splice(0, this.stderrLines.length - stderrRing.lines)
  }

  private kill(): void {
    this.transport.forceClose()
  }

  private lose(cause: SsisHostLoss, error?: SsisHostError): void {
    if (this.loss) return
    this.loss = cause
    this.clock.clearTimeout(this.helloTimer)
    this.clock.clearTimeout(this.pingTimer)
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.sensitiveResponseIds.clear()
    this.sensitiveEventIds.clear()
    const unavailable = ssisHostFailureMessage(cause, this.packaged)
    for (const request of pending) {
      this.clock.clearTimeout(request.timer)
      request.reject(error ?? (unavailable ? new SsisHostError('HOST_UNAVAILABLE', unavailable) : new SsisHostError('HOST_LOST', ssisHostSentences.lost)))
    }
    for (const queued of this.queue.splice(0)) if (queued.sensitive) queued.frame.fill(0)
    this.queuedBytes = 0
    this.rejectReady(cause)
    if (cause.reason !== 'exit' && cause.reason !== 'spawn' && cause.reason !== 'closed') this.kill()
    for (const listener of this.lossListeners.splice(0)) listener(cause)
  }
}
