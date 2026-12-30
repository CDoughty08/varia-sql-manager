import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { isSafeSshFilePath } from '../../shared/ssis-studio/remote-hosts.ts'

export interface SshTunnelConfig {
  readonly sshHost: string
  readonly sshPort?: number
  readonly sshUser?: string
  readonly remotePort: number
  readonly localPort?: number
  readonly identityFile?: string
  readonly knownHostsFile?: string
  readonly sshBinary?: string
  readonly connectTimeoutSeconds?: number
}

export interface ActiveSshTunnel {
  readonly localHost: '127.0.0.1'
  readonly localPort: number
  readonly remotePort: number
  readonly pid: number | undefined
  readonly closed: Promise<void>
  close(): Promise<void>
}

export interface SshTunnelRunnerDeps {
  readonly spawn?: typeof spawnProcess
  readonly allocateLocalPort?: () => Promise<number>
  readonly probeReady?: (port: number, signal: AbortSignal) => Promise<void>
  readonly platform?: NodeJS.Platform
  readonly readyTimeoutMs?: number
}

const CONTROL_OR_WHITESPACE = /[\x00-\x1f\x7f\s]/
const SAFE_HOSTNAME = /^[A-Za-z0-9._:\-[\]]+$/
const SAFE_USERNAME = /^[A-Za-z0-9._@\\-]+$/
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

function scrubTerminalText(text: string): string {
  return text
    .replace(ANSI_ESCAPE, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
}

export class SshTunnelValidationError extends Error {
  readonly code = 'INVALID_PARAMS'
  constructor(message: string) {
    super(message)
    this.name = 'SshTunnelValidationError'
  }
}

/**
 * Validates and builds hardened OS `ssh` CLI arguments for loopback port forwarding to `Varia.SsisRemoteHost`.
 * Strictly rejects leading `-` option injection, control characters / CRLF, whitespace in host/user,
 * and out-of-range ports. Always spawns with `shell: false` and `--` argument terminator.
 */
export function buildHardenedSshArgs(config: SshTunnelConfig, localPort: number): readonly string[] {
  const host = (config.sshHost ?? '').trim()
  if (!host || host.length > 255) {
    throw new SshTunnelValidationError('SSH host is required and must be at most 255 characters.')
  }
  if (host.startsWith('-')) {
    throw new SshTunnelValidationError('SSH host cannot start with "-" (option injection rejected).')
  }
  if (CONTROL_OR_WHITESPACE.test(host) || !SAFE_HOSTNAME.test(host)) {
    throw new SshTunnelValidationError('SSH host contains invalid characters or whitespace.')
  }

  const user = config.sshUser !== undefined ? config.sshUser.trim() : ''
  if (user.length > 128) {
    throw new SshTunnelValidationError('SSH user must be at most 128 characters.')
  }
  if (user.length > 0) {
    if (user.startsWith('-')) {
      throw new SshTunnelValidationError('SSH user cannot start with "-" (option injection rejected).')
    }
    if (CONTROL_OR_WHITESPACE.test(user) || !SAFE_USERNAME.test(user)) {
      throw new SshTunnelValidationError('SSH user contains invalid characters or whitespace.')
    }
  }

  const sshPort = config.sshPort ?? 22
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new SshTunnelValidationError('SSH port must be an integer between 1 and 65535.')
  }

  if (!Number.isInteger(config.remotePort) || config.remotePort < 1 || config.remotePort > 65535) {
    throw new SshTunnelValidationError('Remote host port must be an integer between 1 and 65535.')
  }

  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new SshTunnelValidationError('Local tunnel port must be an integer between 1 and 65535.')
  }

  const timeoutSec = config.connectTimeoutSeconds ?? 15
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 120) {
    throw new SshTunnelValidationError('SSH connect timeout must be between 1 and 120 seconds.')
  }

  const args: string[] = [
    '-N',
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', `ConnectTimeout=${timeoutSec}`,
    '-p', String(sshPort),
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${config.remotePort}`
  ]

  if (config.identityFile !== undefined && config.identityFile.trim().length > 0) {
    const idFile = config.identityFile.trim()
    if (!isSafeSshFilePath(idFile)) {
      throw new SshTunnelValidationError('SSH identityFile path is invalid or points to a prohibited UNC/device path.')
    }
    args.push('-i', idFile)
  }

  if (config.knownHostsFile !== undefined && config.knownHostsFile.trim().length > 0) {
    const khFile = config.knownHostsFile.trim()
    if (!isSafeSshFilePath(khFile)) {
      throw new SshTunnelValidationError('SSH knownHostsFile path is invalid or points to a prohibited UNC/device path.')
    }
    const formattedKh = /\s/.test(khFile) ? `"${khFile}"` : khFile
    args.push('-o', `UserKnownHostsFile=${formattedKh}`)
  }

  const destination = user.length > 0 ? `${user}@${host}` : host
  args.push('--', destination)
  return args
}

export function resolveDefaultSshBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    return `${systemRoot}\\System32\\OpenSSH\\ssh.exe`
  }
  return '/usr/bin/ssh'
}

export function buildScrubbedSshEnv(baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const allow = platform === 'win32'
    ? ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'SSH_AUTH_SOCK']
    : ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSH_AUTH_SOCK']
  for (const key of allow) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }
  return env
}

export function allocateEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      server.close(closeErr => {
        if (closeErr) reject(closeErr)
        else if (port > 0) resolve(port)
        else reject(new Error('Could not allocate an ephemeral loopback port for SSH tunnel.'))
      })
    })
  })
}

async function waitForLoopbackListener(port: number, signal: AbortSignal): Promise<void> {
  const { connect } = await import('node:net')
  while (!signal.aborted) {
    const ok = await new Promise<boolean>(resolve => {
      const socket = connect({ host: '127.0.0.1', port })
      const finish = (connected: boolean) => {
        socket.removeAllListeners()
        socket.destroy()
        resolve(connected)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      socket.setTimeout(250, () => finish(false))
    })
    if (ok) return
    await new Promise<void>(resolve => {
      if (signal.aborted) { resolve(); return }
      const onAbort = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, 60)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  throw new Error('SSH tunnel did not establish a local loopback listener before timeout or exit.')
}

/**
 * Manages hardened client-side OS `ssh` loopback port-forwarding tunnels so Varia Desktop can reach
 * a loopback-bound `Varia.SsisRemoteHost` (`127.0.0.1:47921`) with zero LAN firewall rules and full
 * end-to-end mTLS. Tracks all active tunnels for unconditional teardown during `will-quit` (`shutdown.ts`).
 */
export class SshTunnelRunner {
  private readonly spawnFn: typeof spawnProcess
  private readonly allocatePort: () => Promise<number>
  private readonly probeReady: (port: number, signal: AbortSignal) => Promise<void>
  private readonly platform: NodeJS.Platform
  private readonly readyTimeoutMs: number
  private readonly active = new Set<ActiveSshTunnel>()
  private readonly inFlightAborts = new Set<AbortController>()
  private readonly closingTunnels = new Set<Promise<void>>()
  private closeEpoch = 0

  constructor(deps: SshTunnelRunnerDeps = {}) {
    this.spawnFn = deps.spawn ?? spawnProcess
    this.allocatePort = deps.allocateLocalPort ?? allocateEphemeralLoopbackPort
    this.probeReady = deps.probeReady ?? waitForLoopbackListener
    this.platform = deps.platform ?? process.platform
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 15_000
  }

  get activeCount(): number {
    return this.active.size
  }

  async open(config: SshTunnelConfig): Promise<ActiveSshTunnel> {
    const openEpoch = this.closeEpoch
    const readyAbort = new AbortController()
    this.inFlightAborts.add(readyAbort)
    try {
      const localPort = config.localPort ?? await this.allocatePort()
      if (this.closeEpoch !== openEpoch) {
        throw new Error(`SSH tunnel to ${config.sshHost} failed: SSH tunnel runner was closed while opening.`)
      }
      const args = buildHardenedSshArgs(config, localPort)

      const binary = (config.sshBinary ?? '').trim() || resolveDefaultSshBinary(this.platform)
      if (!isSafeSshFilePath(binary)) {
        throw new SshTunnelValidationError('SSH binary path is invalid or points to a prohibited UNC/device path.')
      }

      const child: ChildProcess = this.spawnFn(binary, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildScrubbedSshEnv(process.env, this.platform)
      })

      let stderrText = ''
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        if (stderrText.length < 4096) stderrText += chunk.slice(0, 4096 - stderrText.length)
      })

      let resolveClosed!: () => void
      const closed = new Promise<void>(resolve => { resolveClosed = resolve })
      let exited = false
      let exitReason = ''

      const markClosed = (reason: string) => {
        if (exited) return
        exited = true
        exitReason = reason
        readyAbort.abort()
        resolveClosed()
      }

      child.once('error', (err: NodeJS.ErrnoException) => {
        markClosed(err.code === 'ENOENT' ? `OS ssh client was not found at '${binary}'.` : (err.message || 'Failed to spawn ssh.'))
      })
      child.once('close', (code, signal) => {
        const detail = scrubTerminalText(stderrText)
        markClosed(detail || (signal ? `ssh terminated by ${signal}` : `ssh exited with code ${code ?? -1}`))
      })

      let closing = false
      let closePromise: Promise<void> | undefined
      const tunnel: ActiveSshTunnel = {
        localHost: '127.0.0.1',
        localPort,
        remotePort: config.remotePort,
        pid: child.pid,
        closed,
        close: () => {
          closing = true
          readyAbort.abort()
          this.active.delete(tunnel)
          if (closePromise) return closePromise
          const promise = (async () => {
            if (!exited && child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGTERM') } catch { /* ignore */ }
              const killTimer = setTimeout(() => {
                if (!exited && child.exitCode === null && child.signalCode === null) {
                  try { child.kill('SIGKILL') } catch { /* ignore */ }
                }
              }, 1500)
              let waitTimer: ReturnType<typeof setTimeout> | undefined
              try {
                await Promise.race([
                  closed,
                  new Promise<void>(r => { waitTimer = setTimeout(r, 2000) })
                ])
              } finally {
                clearTimeout(killTimer)
                if (waitTimer !== undefined) clearTimeout(waitTimer)
              }
            }
          })()
          closePromise = promise
          this.closingTunnels.add(promise)
          void promise.finally(() => { this.closingTunnels.delete(promise) })
          return promise
        }
      }

      if (this.closeEpoch !== openEpoch) {
        await tunnel.close()
        throw new Error(`SSH tunnel to ${config.sshHost} failed: SSH tunnel runner was closed while opening.`)
      }

      this.active.add(tunnel)
      void closed.then(() => { this.active.delete(tunnel) })

      const timeoutHandle = setTimeout(() => readyAbort.abort(), this.readyTimeoutMs)
      try {
        await this.probeReady(localPort, readyAbort.signal)
        if (closing || this.closeEpoch !== openEpoch) {
          throw new Error('SSH tunnel runner was closed while opening.')
        }
        if (exited) {
          throw new Error(exitReason || 'SSH tunnel exited before becoming ready.')
        }
        return tunnel
      } catch (error) {
        await tunnel.close()
        const detail = exitReason || (error instanceof Error ? error.message : 'Could not establish SSH tunnel.')
        throw new Error(`SSH tunnel to ${config.sshHost} failed: ${detail}`)
      } finally {
        clearTimeout(timeoutHandle)
      }
    } finally {
      this.inFlightAborts.delete(readyAbort)
    }
  }

  async closeAll(): Promise<void> {
    this.closeEpoch++
    for (const controller of [...this.inFlightAborts]) {
      controller.abort()
    }
    const list = [...this.active]
    await Promise.allSettled([...list.map(t => t.close()), ...this.closingTunnels])
  }
}
