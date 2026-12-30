import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2'
import type { SsisHostLossReason } from '../../shared/ssis-host/methods'
import type { SsisHostSpawnSpec } from './spawn-spec'

export interface ProtocolTransportCloseInfo {
  readonly reason: SsisHostLossReason
  readonly detail: string
  readonly exitCode?: number | null
  readonly signal?: string | null
}

/**
 * Byte-stream transport abstraction decoupling Protocol v2 framing (`SsisHostConnection`)
 * from stdio child processes so both local `Varia.SsisHost.exe` and remote `Varia.SsisRemoteHost`
 * HTTP/2 mTLS streams share identical framing, sensitivity zeroing, and watchdog semantics.
 */
export interface ProtocolStreamTransport {
  readonly kind: 'stdio' | 'http2'
  readonly packaged: boolean
  readonly pid: number | undefined
  readonly writableLength: number
  readonly writableDestroyed: boolean
  readonly closed: Promise<void>
  write(frame: Uint8Array, onWritten?: () => void): void
  end(): void
  forceClose(): void
  onData(listener: (chunk: Uint8Array) => void): void
  onEnd(listener: () => void): void
  onStderr(listener: (text: string) => void): void
  onClose(listener: (info: ProtocolTransportCloseInfo) => void): void
}

export class StdioProtocolTransport implements ProtocolStreamTransport {
  readonly kind = 'stdio' as const
  readonly packaged: boolean
  readonly closed: Promise<void>

  private readonly child: ChildProcessWithoutNullStreams
  private started = false
  private closedEmitted = false
  private closeInfo: ProtocolTransportCloseInfo | undefined
  private closeListeners: ((info: ProtocolTransportCloseInfo) => void)[] = []

  constructor(spec: SsisHostSpawnSpec, spawnFn: typeof spawnProcess = spawnProcess) {
    this.packaged = spec.packaged
    const child = spawnFn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      stdio: 'pipe'
    })
    this.child = child

    let resolveClosed: () => void = () => {}
    this.closed = new Promise<void>(resolve => { resolveClosed = resolve })

    child.once('spawn', () => { this.started = true })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (!this.started) resolveClosed()
      this.emitClose({ reason: this.started ? 'exit' : 'spawn', detail: error.code ?? error.name })
    })
    child.on('close', (code, signal) => {
      resolveClosed()
      this.emitClose({
        reason: 'exit',
        detail: signal ? 'signal ' + signal : 'exit code ' + code,
        exitCode: code,
        signal
      })
    })
    child.stdin.on('error', () => {
      if (this.started) this.emitClose({ reason: 'exit', detail: 'stdin closed' })
    })
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
      resolveClosed()
      this.emitClose({
        reason: 'exit',
        detail: child.signalCode ? 'signal ' + child.signalCode : 'exit code ' + child.exitCode,
        exitCode: child.exitCode,
        signal: child.signalCode
      })
    }
  }

  get pid(): number | undefined { return this.child.pid }
  get writableLength(): number { return this.child.stdin.writableLength }
  get writableDestroyed(): boolean { return this.child.stdin.destroyed }

  write(frame: Uint8Array, onWritten?: () => void): void {
    if (this.child.stdin.destroyed) {
      onWritten?.()
      return
    }
    try {
      this.child.stdin.write(frame, onWritten ? () => onWritten() : undefined)
    } catch (error) {
      onWritten?.()
      throw error
    }
  }

  end(): void {
    if (!this.child.stdin.destroyed) this.child.stdin.end()
  }

  forceClose(): void {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL')
    }
  }

  onData(listener: (chunk: Uint8Array) => void): void {
    this.child.stdout.on('data', (chunk: Buffer) => listener(chunk))
  }

  onEnd(listener: () => void): void {
    this.child.stdout.on('end', listener)
  }

  onStderr(listener: (text: string) => void): void {
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (text: string) => listener(text))
  }

  onClose(listener: (info: ProtocolTransportCloseInfo) => void): void {
    if (this.closeInfo) {
      const info = this.closeInfo
      queueMicrotask(() => listener(info))
      return
    }
    this.closeListeners.push(listener)
  }

  private emitClose(info: ProtocolTransportCloseInfo): void {
    if (this.closedEmitted) return
    this.closedEmitted = true
    this.closeInfo = info
    for (const listener of this.closeListeners.splice(0)) listener(info)
  }
}

export interface Http2ProtocolTransportOptions {
  readonly stream: ClientHttp2Stream
  readonly session?: ClientHttp2Session
  readonly closeSessionOnEnd?: boolean
  readonly onDispose?: () => void
}

/**
 * Full-duplex HTTP/2 stream transport wrapping `POST /v2/session` on `Varia.SsisRemoteHost`.
 * Preserves Protocol v2 frame boundaries and zero-copy sensitive buffer wiping on write completion.
 */
export class Http2ProtocolTransport implements ProtocolStreamTransport {
  readonly kind = 'http2' as const
  readonly packaged = true
  readonly pid = undefined
  readonly closed: Promise<void>

  private readonly stream: ClientHttp2Stream
  private readonly session?: ClientHttp2Session
  private readonly closeSessionOnEnd: boolean
  private readonly onDispose?: () => void
  private closedEmitted = false
  private closeInfo: ProtocolTransportCloseInfo | undefined
  private closeListeners: ((info: ProtocolTransportCloseInfo) => void)[] = []

  constructor(options: Http2ProtocolTransportOptions) {
    this.stream = options.stream
    this.session = options.session
    this.closeSessionOnEnd = options.closeSessionOnEnd === true
    this.onDispose = options.onDispose

    let resolveClosed: () => void = () => {}
    this.closed = new Promise<void>(resolve => { resolveClosed = resolve })

    const finish = (info: ProtocolTransportCloseInfo) => {
      if (this.closedEmitted) return
      this.closedEmitted = true
      this.closeInfo = info
      resolveClosed()
      if (this.closeSessionOnEnd && this.session && !this.session.closed && !this.session.destroyed) {
        try { this.session.close() } catch { /* ignore */ }
      }
      try { this.onDispose?.() } catch { /* ignore */ }
      for (const listener of this.closeListeners.splice(0)) listener(info)
    }

    this.stream.on('error', (error: NodeJS.ErrnoException) => {
      finish({ reason: 'exit', detail: error.code ?? error.message ?? 'http2 stream error' })
    })
    this.stream.on('close', () => {
      const rst = this.stream.rstCode
      finish({
        reason: 'exit',
        detail: rst ? `http2 rst ${rst}` : 'http2 stream closed',
        exitCode: rst || 0
      })
    })
    if (this.session) {
      this.session.on('error', (error: NodeJS.ErrnoException) => {
        finish({ reason: 'exit', detail: error.code ?? error.message ?? 'http2 session error' })
      })
      this.session.on('close', () => {
        finish({ reason: 'exit', detail: 'http2 session closed', exitCode: 0 })
      })
    }
    if (this.stream.destroyed === true || this.stream.closed === true) {
      const rst = this.stream.rstCode
      finish({
        reason: 'exit',
        detail: rst ? `http2 rst ${rst}` : 'http2 stream closed',
        exitCode: rst || 0
      })
    } else if (this.session && (this.session.destroyed === true || this.session.closed === true)) {
      finish({ reason: 'exit', detail: 'http2 session closed', exitCode: 0 })
    }
  }

  get writableLength(): number { return this.stream.writableLength }
  get writableDestroyed(): boolean { return this.stream.destroyed || this.stream.writableEnded }

  write(frame: Uint8Array, onWritten?: () => void): void {
    if (this.stream.destroyed || this.stream.writableEnded) {
      onWritten?.()
      return
    }
    try {
      this.stream.write(frame, onWritten ? () => onWritten() : undefined)
    } catch (error) {
      onWritten?.()
      throw error
    }
  }

  end(): void {
    if (!this.stream.destroyed && !this.stream.writableEnded) {
      try { this.stream.end() } catch { /* ignore */ }
    }
  }

  forceClose(): void {
    if (!this.stream.destroyed) {
      try { this.stream.destroy() } catch { /* ignore */ }
    }
    if (this.closeSessionOnEnd && this.session && !this.session.destroyed) {
      try { this.session.destroy() } catch { /* ignore */ }
    }
  }

  onData(listener: (chunk: Uint8Array) => void): void {
    this.stream.on('data', (chunk: Buffer | Uint8Array) => listener(chunk))
  }

  onEnd(listener: () => void): void {
    this.stream.on('end', listener)
  }

  onStderr(_listener: (text: string) => void): void {
    // HTTP/2 sessions have no separate stderr pipe; remote diagnostics arrive via structured RPC errors.
  }

  onClose(listener: (info: ProtocolTransportCloseInfo) => void): void {
    if (this.closeInfo) {
      const info = this.closeInfo
      queueMicrotask(() => listener(info))
      return
    }
    this.closeListeners.push(listener)
  }
}
