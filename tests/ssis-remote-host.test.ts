import { createHash, generateKeyPairSync, sign as cryptoSign, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createSecureServer, type Http2SecureServer, type ServerHttp2Session } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION, limits } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethods } from '../src/shared/ssis-host/methods'
import {
  formatSha256Fingerprint,
  isValidAllowedRootPath,
  isValidRemoteHostExecutablePath,
  isValidWindowsServiceAccount,
  normalizeSha256Fingerprint,
  parsePairingUri,
  ssisLocalRemoteHostInstallSchema,
  ssisLocalRemoteHostPolicyUpdateSchema,
  ssisLocalRemoteHostUninstallSchema,
  ssisRemoteExtApplySchema,
  ssisRemoteExtInspectSchema,
  ssisRemoteHostPairSchema,
  ssisRemoteHostSshConfigSchema
} from '../src/shared/ssis-studio/remote-hosts'
import { lockedCipher, testCipher } from '../src/main/secret-cipher'
import { SsisHostConnection } from '../src/main/ssis-host/connection'
import { runWillQuitShutdown } from '../src/main/ssis-host/shutdown'
import { Http2ProtocolTransport, type ProtocolStreamTransport, type ProtocolTransportCloseInfo } from '../src/main/ssis-host/transport'
import { SsisExecutionRouter, createRoutedSsisHostTransport } from '../src/main/ssis-studio/execution-router'
import {
  LocalWindowsRemoteHostManager,
  RemoteHostRegistry,
  generateEcdsaP256KeyAndCsr
} from '../src/main/ssis-studio/remote-hosts'
import { SsisRemoteExtensionEditorService, SsisRemoteExtensionUntrustedError } from '../src/main/ssis-studio/remote-extension-editor'
import { registerSsisStudioRemoteHostsIpc, syncRemoteHostsToRouter } from '../src/main/ssis-studio/remote-hosts-ipc'
import { REMOTE_REQUIRED_METHODS } from '../src/main/ssis-studio/remote-windows-provider'
import { SshTunnelRunner, SshTunnelValidationError, buildHardenedSshArgs } from '../src/main/ssis-studio/ssh-tunnel'

// Minimal DER helper to mint self-signed ECDSA P-256 X.509 v3 certificates for real TLS 1.3 HTTP/2 tests (zero OpenSSL dep).
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8 }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
function derTag(tag: number, content: Buffer): Buffer { return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]) }
function derSeq(...items: Buffer[]): Buffer { return derTag(0x30, Buffer.concat(items)) }
function derSet(...items: Buffer[]): Buffer { return derTag(0x31, Buffer.concat(items)) }
function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!
    const enc = [v & 0x7f]
    v >>= 7
    while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v >>= 7 }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}
function derInt(bytes: Buffer): Buffer { return derTag(0x02, bytes[0]! >= 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes) }
function derBitStr(bytes: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes])) }
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const s = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(s, 'ascii'))
}
function toPem(label: string, der: Buffer): string {
  return `-----BEGIN ${label}-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`
}
function mintSelfSignedEcdsaCert(cn: string): {
  keyPem: string
  certPem: string
  fingerprintSha256: string
  signPublicKeySpki: (spkiDer: Buffer, subjectCn: string) => { certPem: string; thumbprintSha256: string }
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')) // ecdsa-with-SHA256
  const issuer = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(cn, 'utf8')))))
  const now = new Date(Date.now() - 60_000)
  const exp = new Date(Date.now() + 30 * 86_400_000)
  const buildSigned = (subjectCn: string, targetSpki: Buffer) => {
    const subj = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(subjectCn, 'utf8')))))
    const tbs = derSeq(
      derTag(0xa0, derInt(Buffer.from([0x02]))),
      derInt(Buffer.from([0x01, 0x23, 0x45, 0x67])),
      sigAlg,
      issuer,
      derSeq(derUtcTime(now), derUtcTime(exp)),
      subj,
      targetSpki
    )
    const sig = cryptoSign('sha256', tbs, privateKey)
    const certDer = derSeq(tbs, sigAlg, derBitStr(sig))
    return {
      certPem: toPem('CERTIFICATE', certDer),
      thumbprintSha256: createHash('sha256').update(certDer).digest('hex')
    }
  }
  const root = buildSigned(cn, spki)
  return {
    keyPem,
    certPem: root.certPem,
    fingerprintSha256: root.thumbprintSha256,
    signPublicKeySpki: (targetSpki, subjectCn) => buildSigned(subjectCn, targetSpki)
  }
}

function readDerElement(buf: Buffer, offset: number): { start: number; end: number; contentStart: number; length: number } {
  let lenByte = buf[offset + 1]!
  let len = 0
  let headerLen = 2
  if (lenByte < 0x80) {
    len = lenByte
  } else {
    const numBytes = lenByte & 0x7f
    headerLen = 2 + numBytes
    for (let i = 0; i < numBytes; i++) len = (len << 8) | buf[offset + 2 + i]!
  }
  return { start: offset, end: offset + headerLen + len, contentStart: offset + headerLen, length: len }
}

function extractSpkiFromCsrPem(csrPem: string): Buffer {
  const b64 = csrPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const der = Buffer.from(b64, 'base64')
  const outer = readDerElement(der, 0) // CertificationRequest SEQUENCE
  const info = readDerElement(der, outer.contentStart) // CertificationRequestInfo SEQUENCE
  const ver = readDerElement(der, info.contentStart) // version INTEGER
  const subj = readDerElement(der, ver.end) // subject Name SEQUENCE
  const spki = readDerElement(der, subj.end) // subjectPKInfo SEQUENCE
  return der.subarray(spki.start, spki.end)
}

const tempDirs: string[] = []
const servers: Http2SecureServer[] = []
const serverSessions = new Set<ServerHttp2Session>()

function trackServer(server: Http2SecureServer): Http2SecureServer {
  servers.push(server)
  server.on('session', sess => {
    serverSessions.add(sess)
    sess.once('close', () => { serverSessions.delete(sess) })
  })
  return server
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'varia-pr8b2-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const sess of [...serverSessions]) {
    try { sess.destroy() } catch { /* ignore */ }
    serverSessions.delete(sess)
  }
  for (const s of servers.splice(0)) {
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('PR 8B-2 — ProtocolStreamTransport & provider-scoped HELLO', () => {
  it('speaks Protocol v2 over a custom ProtocolStreamTransport with provider-scoped requiredMethods and sensitive zeroing', async () => {
    const parser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
    let dataCb: ((chunk: Uint8Array) => void) | undefined
    let closeCb: ((info: ProtocolTransportCloseInfo) => void) | undefined
    let resolveClosed!: () => void
    const closed = new Promise<void>(r => { resolveClosed = r })
    const sentSensitiveFrames: Uint8Array[] = []
    let ended = false

    const transport: ProtocolStreamTransport = {
      kind: 'http2',
      packaged: true,
      pid: undefined,
      get writableLength() { return 0 },
      get writableDestroyed() { return ended },
      closed,
      write(frame, onWritten) {
        if (frame[2] === FrameKind.REQUEST) sentSensitiveFrames.push(frame)
        const copy = Uint8Array.from(frame)
        onWritten?.()
        for (const parsed of parser.push(copy)) {
          if (parsed.oversize) continue
          if (parsed.kind === FrameKind.HELLO) {
            // Remote host omits local-only ssisHost.dpapi.* methods.
            const remoteMethods = ssisHostMethods.filter(m => !m.startsWith('ssisHost.dpapi.'))
            dataCb?.(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
              version: PROTOCOL_VERSION,
              generation: 1,
              pid: 9999,
              runtime: '.NET Framework 4.8 (remote)',
              platform: 'Windows Server 2025',
              arch: 'x64',
              maxFrameBytes: limits.requestBody,
              methods: remoteMethods
            })))
          } else if (parsed.kind === FrameKind.REQUEST) {
            const req = decodeControl(parsed.body) as { method: string }
            if (req.method === 'ssisHost.extensions.inspect') {
              dataCb?.(encodeFrame(FrameKind.RESPONSE, parsed.id, 0, encodeControl({
                result: {
                  ok: true,
                  status: 'succeeded',
                  targetKind: 'task',
                  targetName: 'Custom Task',
                  reflectionMode: 'managedDts',
                  categories: ['General'],
                  properties: []
                }
              })))
            }
          }
        }
      },
      end() {
        if (ended) return
        ended = true
        resolveClosed()
        closeCb?.({ reason: 'exit', detail: 'closed' })
      },
      forceClose() { this.end() },
      onData(cb) { dataCb = cb },
      onEnd() {},
      onStderr() {},
      onClose(cb) { closeCb = cb }
    }

    const conn = new SsisHostConnection(transport, 1, { requiredMethods: REMOTE_REQUIRED_METHODS })
    const hello = await conn.ready
    expect(hello.pid).toBe(9999)
    expect(conn.isMethodSupported('ssisHost.extensions.inspect')).toBe(true)
    expect(conn.isMethodSupported('ssisHost.dpapi.unprotect')).toBe(false)

    const { done } = conn.send('ssisHost.extensions.inspect', {
      trusted: true,
      targetKind: 'task',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      taskName: 'Custom Task'
    }, { deadlineMs: 10_000 })
    const res = await done as { ok: boolean; targetName: string }
    expect(res.ok).toBe(true)
    expect(res.targetName).toBe('Custom Task')
    // Sensitive request frame buffer must be zeroed after write completion.
    expect(sentSensitiveFrames.length).toBe(1)
    expect(sentSensitiveFrames[0]!.every(b => b === 0)).toBe(true)
    await conn.close()
  })
})

describe('PR 8B-2 — Hardened OS-ssh Loopback Tunnel', () => {
  it('builds exact hardened ssh arguments and rejects option injection, CRLF, and bad ports', () => {
    const args = buildHardenedSshArgs({
      sshHost: 'win-etl-01.corp.local',
      sshPort: 2222,
      sshUser: 'etl-admin',
      remotePort: 47921,
      identityFile: '/home/dev/.ssh/id_ed25519',
      knownHostsFile: '/home/dev/.ssh/known_hosts'
    }, 51234)

    expect(args).toEqual([
      '-N', '-T',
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
      '-o', 'ConnectTimeout=15',
      '-p', '2222',
      '-L', '127.0.0.1:51234:127.0.0.1:47921',
      '-i', '/home/dev/.ssh/id_ed25519',
      '-o', 'UserKnownHostsFile=/home/dev/.ssh/known_hosts',
      '--',
      'etl-admin@win-etl-01.corp.local'
    ])

    // H4: Spaces in knownHostsFile are safely double-quoted; quotes and trailing backslashes are rejected.
    const spacedArgs = buildHardenedSshArgs({
      sshHost: 'win-etl-01',
      remotePort: 47921,
      knownHostsFile: 'C:\\Users\\John Doe\\.ssh\\known_hosts'
    }, 51235)
    expect(spacedArgs).toContain('UserKnownHostsFile="C:\\Users\\John Doe\\.ssh\\known_hosts"')
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', knownHostsFile: 'a"b', remotePort: 47921 }, 51235)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', knownHostsFile: 'C:\\dir\\', remotePort: 47921 }, 51235)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', identityFile: 'a"b', remotePort: 47921 }, 51235)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', identityFile: 'C:\\dir\\', remotePort: 47921 }, 51235)).toThrow(SshTunnelValidationError)

    // Option injection (leading '-') rejected on every field
    expect(() => buildHardenedSshArgs({ sshHost: '-oProxyCommand=calc', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', sshUser: '-oProxyCommand=id', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', identityFile: '-bad', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', knownHostsFile: '-bad', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    // Control chars / CRLF / whitespace rejected
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host\r\nProxyCommand=id', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win host', remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', remotePort: 0 }, 51234)).toThrow(SshTunnelValidationError)
    expect(() => buildHardenedSshArgs({ sshHost: 'win-host', sshPort: 70000, remotePort: 47921 }, 51234)).toThrow(SshTunnelValidationError)
  })

  it('spawns with shell:false and tears down cleanly via closeAll and runWillQuitShutdown', async () => {
    let capturedOpts: { shell?: boolean } | undefined
    const killedSignals: string[] = []
    const fakeChild = new EventEmitter() as EventEmitter & {
      pid: number
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      stderr: EventEmitter & { setEncoding: () => void }
      kill: (sig?: string) => boolean
    }
    fakeChild.pid = 77711
    fakeChild.exitCode = null
    fakeChild.signalCode = null
    fakeChild.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} })
    fakeChild.kill = (sig = 'SIGTERM') => {
      killedSignals.push(sig)
      fakeChild.exitCode = 0
      fakeChild.emit('close', 0, null)
      return true
    }

    const runner = new SshTunnelRunner({
      spawn: ((_bin: string, _args: readonly string[], opts: { shell?: boolean }) => {
        capturedOpts = opts
        return fakeChild as never
      }) as never,
      allocateLocalPort: async () => 54321,
      probeReady: async () => {}
    })

    const tunnel = await runner.open({ sshHost: 'win-etl-01', sshUser: 'dev', remotePort: 47921 })
    expect(capturedOpts?.shell).toBe(false)
    expect(tunnel.localHost).toBe('127.0.0.1')
    expect(tunnel.localPort).toBe(54321)
    expect(runner.activeCount).toBe(1)

    const exited = vi.fn()
    await runWillQuitShutdown({
      stopRemoteHosts: () => runner.closeAll(),
      preventDefault: () => {},
      releaseSingleInstanceLock: () => {},
      flushWindowTracker: async () => {},
      markStopped: () => {},
      installArmedUpdate: async () => {},
      exit: exited
    })

    expect(runner.activeCount).toBe(0)
    expect(killedSignals).toContain('SIGTERM')
    expect(exited).toHaveBeenCalledWith(0)
  })
})

describe('PR 8B-2 — Pinned TLS 1.3 HTTP/2 mTLS Pairing, Renewal, Capabilities & RemoteWindowsExecutionProvider', () => {
  it('validates pairing URIs and generates ECDSA P-256 PKCS#10 CSR PEM', () => {
    const fp = 'a1'.repeat(32)
    const parsed = parsePairingUri(`varia-pair://10.0.0.25:47921?fp=${fp.toUpperCase()}&token=AbCdEfGhIjKlMnOpQrStUvWx`)
    expect(parsed.host).toBe('10.0.0.25')
    expect(parsed.port).toBe(47921)
    expect(parsed.serverFingerprintSha256).toBe(fp)
    expect(parsed.token).toBe('AbCdEfGhIjKlMnOpQrStUvWx')
    expect(formatSha256Fingerprint(fp)).toContain(':')
    expect(() => parsePairingUri('https://10.0.0.25:47921?fp=' + fp + '&token=1234567890123456')).toThrow()
    expect(() => parsePairingUri('varia-pair://10.0.0.25:47921?fp=deadbeef&token=1234567890123456')).toThrow()

    const { privateKeyPem, csrPem } = generateEcdsaP256KeyAndCsr('workstation-01')
    expect(privateKeyPem).toContain('BEGIN PRIVATE KEY')
    expect(csrPem).toContain('BEGIN CERTIFICATE REQUEST')
    expect(csrPem).toContain('END CERTIFICATE REQUEST')
  })

  it('pairs, pins SHA-256, encrypts keys via SecretCipher, renews, probes, and routes full Protocol v2 RPC over live TLS 1.3 HTTP/2', async () => {
    const serverCert = mintSelfSignedEcdsaCert('Varia SSIS Remote Host')
    const pairingToken = 'SingleUseToken_128BitEntropy_ABC123'
    let pairCalls = 0
    let renewCalls = 0

    const h2Server = trackServer(createSecureServer({
      key: serverCert.keyPem,
      cert: serverCert.certPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: false
    }))

    h2Server.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      const method = String(headers[':method'] ?? '')

      if (path === '/v2/pair' && method === 'POST') {
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => {
          pairCalls++
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: string; csrPem?: string }
          if (body.token !== pairingToken || !body.csrPem?.includes('BEGIN CERTIFICATE REQUEST')) {
            stream.respond({ ':status': 401, 'content-type': 'application/json' })
            stream.end(JSON.stringify({ ok: false, error: 'INVALID_TOKEN', message: 'Invalid token.' }))
            return
          }
          const issued = serverCert.signPublicKeySpki(extractSpkiFromCsrPem(body.csrPem), 'varia-client-test')
          const verifiedThumb = normalizeSha256Fingerprint(new X509Certificate(issued.certPem).fingerprint256)
          stream.respond({ ':status': 200, 'content-type': 'application/json' })
          stream.end(JSON.stringify({
            ok: true,
            clientCertPem: issued.certPem,
            caCertPem: serverCert.certPem,
            thumbprintSha256: verifiedThumb,
            expiresAtUtc: new Date(Date.now() + 180 * 86_400_000).toISOString()
          }))
        })
        return
      }

      if (path === '/v2/renew' && method === 'POST') {
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => {
          renewCalls++
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { csrPem?: string }
          const issued = serverCert.signPublicKeySpki(extractSpkiFromCsrPem(body.csrPem!), 'varia-client-renewed')
          const verifiedThumb = normalizeSha256Fingerprint(new X509Certificate(issued.certPem).fingerprint256)
          stream.respond({ ':status': 200, 'content-type': 'application/json' })
          stream.end(JSON.stringify({
            ok: true,
            clientCertPem: issued.certPem,
            caCertPem: serverCert.certPem,
            thumbprintSha256: verifiedThumb,
            expiresAtUtc: new Date(Date.now() + 180 * 86_400_000).toISOString()
          }))
        })
        return
      }

      if (path === '/v2/health' && method === 'GET') {
        stream.respond({ ':status': 200, 'content-type': 'application/json' })
        stream.end(JSON.stringify({
          ok: true,
          service: 'Varia.SsisRemoteHost',
          version: '1.0.0',
          mode: 'userSession',
          uptimeSeconds: 42,
          activeSessions: 1,
          activeRuns: 0,
          maxConcurrentRuns: 2
        }))
        return
      }

      if (path === '/v2/capabilities' && method === 'GET') {
        stream.respond({ ':status': 200, 'content-type': 'application/json' })
        stream.end(JSON.stringify({
          hostVersion: '1.0.0',
          os: 'windows',
          arch: 'x64',
          machineName: 'WIN-ETL-01',
          mode: 'userSession',
          ssisBands: [{ band: '17.0', sqlVersionLabel: 'SQL Server 2025', installed: true }],
          highestSsisBand: '17.0',
          supports64BitRuntime: true,
          supports32BitRuntime: true,
          installedOleDbProviders: ['MSOLEDBSQL19', 'Microsoft.ACE.OLEDB.16.0'],
          installedExtensions: ['Tasks/AzureFeaturePack'],
          msdtcAvailable: true,
          sessionId: 1,
          isSession0: false,
          isInteractiveUserSession: true,
          rdsRemoteAppSupported: false,
          remoteWinFormsModes: ['embedded-stream']
        }))
        return
      }

      if (path.startsWith('/v2/session') && method === 'POST') {
        stream.respond({ ':status': 200, 'content-type': 'application/x-varia-protocol-v2' })
        stream.on('end', () => { if (!stream.writableEnded) stream.end() })
        const frameParser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
        stream.on('data', (chunk: Buffer) => {
          for (const frame of frameParser.push(chunk)) {
            if (frame.oversize) continue
            if (frame.kind === FrameKind.HELLO) {
              const clientHello = decodeControl(frame.body) as { generation: number }
              stream.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
                version: PROTOCOL_VERSION,
                generation: clientHello.generation,
                pid: 4242,
                runtime: '.NET Framework 4.8',
                platform: 'Windows 11',
                arch: 'x64',
                maxFrameBytes: limits.requestBody,
                methods: ssisHostMethods.filter(m => !m.startsWith('ssisHost.dpapi.'))
              })))
            } else if (frame.kind === FrameKind.REQUEST) {
              const req = decodeControl(frame.body) as { method: string; params: Record<string, unknown> }
              if (req.method === 'ssisHost.probe') {
                stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                  result: {
                    supported: true,
                    arch: 'x64',
                    runtime: '.NET Framework 4.8',
                    dpapiAvailable: false,
                    staReady: true,
                    bands: [{ band: '17.0', sqlVersion: '2025', installed: true }]
                  }
                })))
              } else if (req.method === 'ssisHost.exec.run') {
                stream.write(encodeFrame(FrameKind.EVENT, frame.id, 0, encodeControl({
                  type: 'execution.viewerBatch',
                  runId: req.params.runId,
                  viewerId: 'v1',
                  seq: 1,
                  iterationIndex: 1,
                  bufferIndex: 1,
                  rows: [['1001', 'Widget']],
                  totalRowsSeen: 1,
                  rowsSampled: 1,
                  truncatedCells: 0,
                  rowsCapped: false,
                  bytesCapped: false,
                  paused: false,
                  endOfRowset: true
                })))
                stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                  result: {
                    ok: true,
                    status: 'succeeded',
                    elapsedMs: 25,
                    ssisHostPid: 4242,
                    errorCount: 0,
                    warningCount: 0,
                    droppedEvents: 0,
                    skippedExecutableIds: [],
                    message: 'Remote execution succeeded.'
                  }
                })))
              } else if (req.method === 'ssisHost.extensions.inspect') {
                stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                  result: {
                    ok: true,
                    status: 'succeeded',
                    targetKind: 'task',
                    targetName: 'BigQuery Query Task',
                    usesAceCodeEditor: true,
                    reflectionMode: 'managedDts',
                    categories: ['Query & Script'],
                    properties: [{
                      name: 'QueryText',
                      displayName: 'Query Text',
                      category: 'Query & Script',
                      clrType: 'System.String',
                      editorKind: 'code',
                      codeLanguage: 'googlesql',
                      value: 'SELECT 1',
                      readOnly: false,
                      isSensitive: false
                    }]
                  }
                })))
              }
            }
          }
        })
        return
      }

      stream.respond({ ':status': 404 })
      stream.end()
    })

    await new Promise<void>(resolve => h2Server.listen(0, '127.0.0.1', resolve))
    const port = (h2Server.address() as { port: number }).port
    const dir = makeTempDir()
    const storePath = join(dir, 'ssis-remote-hosts.json')

    // 1. Fail-closed when OS safeStorage is unavailable.
    const lockedRegistry = new RemoteHostRegistry({ filePath: storePath, cipher: lockedCipher('no-keyring') })
    await expect(lockedRegistry.pairHost({
      pairingUri: `varia-pair://127.0.0.1:${port}?fp=${serverCert.fingerprintSha256}&token=${pairingToken}`,
      transport: 'mtls'
    })).rejects.toThrow(/OS credential storage is unavailable/)

    // 2. Reject wrong SHA-256 fingerprint pin BEFORE sending pairing token!
    const registry = new RemoteHostRegistry({ filePath: storePath, cipher: testCipher() })
    await expect(registry.pairHost({
      pairingUri: `varia-pair://127.0.0.1:${port}?fp=${'f'.repeat(64)}&token=${pairingToken}`,
      transport: 'mtls'
    })).rejects.toThrow(/fingerprint mismatch/i)
    expect(pairCalls).toBe(0)

    // 3. Pair cleanly with matching SHA-256 fingerprint pin.
    const paired = await registry.pairHost({
      pairingUri: `varia-pair://127.0.0.1:${port}?fp=${serverCert.fingerprintSha256}&token=${pairingToken}`,
      transport: 'mtls'
    })
    expect(pairCalls).toBe(1)
    expect(paired.label).toBe('WIN-ETL-01')
    expect(paired.capabilities?.highestSsisBand).toBe('17.0')
    expect(paired.capabilities?.remoteWinFormsModes).toEqual(['embedded-stream'])

    // Verify private key is NEVER stored plaintext on disk!
    const rawOnDisk = readFileSync(storePath, 'utf8')
    expect(rawOnDisk).not.toContain('BEGIN PRIVATE KEY')
    expect(rawOnDisk).not.toContain('BEGIN EC PRIVATE KEY')
    expect(rawOnDisk).toContain('encryptedPrivateKeyBase64')

    // 4. Test connection & renew certificate.
    const health = await registry.testHost(paired.id)
    expect(health.ok).toBe(true)
    expect(health.mode).toBe('userSession')

    const renewed = await registry.renewCertificate(paired.id)
    expect(renewCalls).toBe(1)
    expect(renewed.status).toBe('connected')

    // 5. Register in SsisExecutionRouter & run full Protocol v2 RPC + Live Data Viewer event streaming!
    const router = new SsisExecutionRouter()
    await syncRemoteHostsToRouter(registry, router)
    const targets = await router.listTargets()
    expect(targets.targets.some(t => t.targetId === paired.targetId && t.available)).toBe(true)

    await router.selectTarget(paired.targetId)
    const routed = createRoutedSsisHostTransport(router)
    expect(routed.supported).toBe(true)

    const probed = await routed.probe('17.0')
    expect(probed.supported).toBe(true)

    const viewerEvents: unknown[] = []
    const execRes = await routed.runExecution({
      trusted: true,
      runId: 'run-remote-1',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      targetBand: '17.0'
    }, {
      onEvent: ev => { viewerEvents.push(ev) }
    })
    expect(execRes.ok).toBe(true)
    expect(viewerEvents.length).toBe(1)

    const inspected = await routed.request('ssisHost.extensions.inspect', {
      trusted: true,
      targetKind: 'task',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      taskName: 'BigQuery Query Task'
    })
    expect(inspected.ok).toBe(true)
    expect(inspected.usesAceCodeEditor).toBe(true)
    expect(inspected.properties[0]?.codeLanguage).toBe('googlesql')

    await routed.stop()
    expect(await registry.removeHost(paired.id)).toBe(true)
  })
})

describe('PR 8B-2 — Workspace Trust Gate, Non-Windows Guard & Strict Zod Schemas', () => {
  it('blocks Tier 1 extension inspect/apply in untrusted workspaces and guards LocalWindowsRemoteHostManager on non-Windows', async () => {
    const router = new SsisExecutionRouter()
    const editorSvc = new SsisRemoteExtensionEditorService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-1',
          canonicalRoot: '/tmp/untrusted',
          canonicalPath: '/tmp/untrusted/Pkg.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        invokeBackend: vi.fn(),
        updatePackageMetadata: vi.fn()
      } as never,
      trust: { isTrusted: async () => false },
      router
    })

    await expect(editorSvc.inspect({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask'
    })).rejects.toThrow(SsisRemoteExtensionUntrustedError)

    await expect(editorSvc.apply({
      packageId: 'pkg-1',
      targetKind: 'task',
      taskName: 'CustomTask',
      updates: [{ name: 'QueryText', value: 'SELECT 1' }]
    })).rejects.toThrow(SsisRemoteExtensionUntrustedError)

    // Non-Windows safe degradation
    const linuxMgr = new LocalWindowsRemoteHostManager({ platform: 'linux' })
    const st = await linuxMgr.getStatus()
    expect(st.supported).toBe(false)
    expect(st.reason).toBe('windows-only')
    await expect(linuxMgr.armPairing(10)).rejects.toThrow(/only available on Windows/)
  })

  it('enforces strict Zod validation on all remote host and extension IPC schemas and rejects untrusted senders', async () => {
    expect(ssisRemoteHostSshConfigSchema.safeParse({ sshHost: '-oProxyCommand=id', sshPort: 22 }).success).toBe(false)
    expect(ssisRemoteHostSshConfigSchema.safeParse({ sshHost: 'win-01', sshUser: 'dev', sshPort: 22 }).success).toBe(true)
    expect(ssisRemoteHostPairSchema.safeParse({ transport: 'mtls', extraField: 1 }).success).toBe(false)
    expect(ssisLocalRemoteHostPolicyUpdateSchema.safeParse({ port: 99999 }).success).toBe(false)
    expect(ssisLocalRemoteHostPolicyUpdateSchema.safeParse({ executablePath: 'C:\\Windows\\System32\\cmd.exe' }).success).toBe(false)
    expect(ssisLocalRemoteHostPolicyUpdateSchema.safeParse({ executablePath: '\\\\attacker\\share\\Varia.SsisRemoteHost.exe' }).success).toBe(false)
    expect(ssisLocalRemoteHostPolicyUpdateSchema.safeParse({ executablePath: 'C:\\Program Files\\Varia\\Varia.SsisRemoteHost.exe' }).success).toBe(false)
    expect(ssisLocalRemoteHostInstallSchema.safeParse({ mode: 'windowsService', account: '--policy' }).success).toBe(false)
    expect(ssisLocalRemoteHostInstallSchema.safeParse({ mode: 'windowsService', account: 'NT AUTHORITY\\SYSTEM' }).success).toBe(false)
    expect(ssisLocalRemoteHostInstallSchema.safeParse({ mode: 'windowsService', account: 'CORP\\svc-ssis$' }).success).toBe(true)
    expect(ssisLocalRemoteHostUninstallSchema.safeParse({ mode: 'userSession' }).success).toBe(true)
    expect(ssisLocalRemoteHostUninstallSchema.safeParse({ mode: 'userSession', account: 'CORP\\u' }).success).toBe(false)
    expect(ssisRemoteExtInspectSchema.safeParse({ packageId: 'p1', targetKind: 'task', taskName: 'T1' }).success).toBe(true)
    expect(ssisRemoteExtApplySchema.safeParse({
      packageId: 'p1',
      targetKind: 'task',
      taskName: 'T1',
      updates: [{ name: 'QueryText', value: 'SELECT 1' }]
    }).success).toBe(true)
    expect(ssisRemoteExtApplySchema.safeParse({
      packageId: 'p1',
      targetKind: 'task',
      updates: [{ name: 'Bad', value: { nested: true } }]
    }).success).toBe(false)

    // L2: Actually invoke registered untrusted IPC handlers and assert fail-closed rejection.
    const handlers = new Map<string, (ev: unknown, arg: unknown) => Promise<{ ok: boolean; error?: string }>>()
    const registry = new RemoteHostRegistry({ filePath: join(makeTempDir(), 'r.json'), cipher: testCipher() })
    registerSsisStudioRemoteHostsIpc({
      ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never) } },
      trusted: () => false,
      registry,
      router: new SsisExecutionRouter(),
      localHostManager: new LocalWindowsRemoteHostManager({ platform: 'linux' })
    })
    for (const ch of [
      'varia:ssis-studio-remote-hosts-list',
      'varia:ssis-studio-local-remote-host-status',
      'varia:ssis-studio-local-remote-host-uninstall'
    ]) {
      const fn = handlers.get(ch)
      expect(fn, ch).toBeDefined()
      const res = await fn!({}, {})
      expect(res).toEqual({ ok: false, error: 'Untrusted IPC sender.' })
    }
  })

  it('enforces Round 1 security fixes: C1 executablePath, H1 account, H2 policy merge, M1 transport zeroing, M2 stderr scrub, H5 timeout, H7 password, L3 load quarantine', async () => {
    // C1: Strict executable path validation
    expect(isValidRemoteHostExecutablePath('C:\\Windows\\System32\\cmd.exe')).toBe(false)
    expect(isValidRemoteHostExecutablePath('\\\\attacker\\share\\Varia.SsisRemoteHost.exe')).toBe(false)
    expect(isValidRemoteHostExecutablePath('\\\\?\\C:\\Varia\\Varia.SsisRemoteHost.exe')).toBe(false)
    expect(isValidRemoteHostExecutablePath('C:\\Varia\\Varia.SsisRemoteHost.exe:ads')).toBe(false)
    expect(isValidRemoteHostExecutablePath('C:\\Varia\\..\\Varia.SsisRemoteHost.exe')).toBe(false)
    expect(isValidRemoteHostExecutablePath('C:\\Program Files\\Varia\\Varia.SsisRemoteHost.exe')).toBe(true)

    // H1: Strict service account validation
    expect(isValidWindowsServiceAccount('--policy')).toBe(false)
    expect(isValidWindowsServiceAccount('NT AUTHORITY\\SYSTEM')).toBe(false)
    expect(isValidWindowsServiceAccount('LocalSystem')).toBe(false)
    expect(isValidWindowsServiceAccount('CORP\\user name')).toBe(false)
    expect(isValidWindowsServiceAccount('CORP\\svc-ssis$')).toBe(true)
    expect(isValidWindowsServiceAccount('.\\local-etl')).toBe(true)
    expect(isValidWindowsServiceAccount('etl@corp.local')).toBe(true)

    // H2: AllowedRoots strict validation + policy merge preservation + M4 default enabled=false
    expect(isValidAllowedRootPath('\\\\?\\C:\\ETL')).toBe(false)
    expect(isValidAllowedRootPath('C:\\ETL\\foo:ads')).toBe(false)
    expect(isValidAllowedRootPath('C:\\ETL\\..\\Windows')).toBe(false)
    expect(isValidAllowedRootPath('C:\\ETL\\Staging')).toBe(true)

    const dir = makeTempDir()
    const policyPath = join(dir, 'remote-host.policy.json')
    const statePath = join(dir, 'local-ui-state.json')
    const fakeExe = join(dir, 'Varia.SsisRemoteHost.exe')
    writeFileSync(fakeExe, 'MZ', 'utf8')
    writeFileSync(policyPath, JSON.stringify({
      bindAddress: '127.0.0.1',
      port: 47921,
      mode: 'userSession',
      blockedTargetHosts: ['169.254.169.254'],
      mappedUserSid: 'S-1-5-21-1001',
      maxStagedPayloadBytes: 134217728,
      idleTimeoutSeconds: 900,
      allowPrivateTargetHosts: false,
      ssisHostExecutablePath: 'C:\\Varia\\Varia.SsisHost.exe',
      dataDirectory: dir,
      allowedFileRoots: ['C:\\Legacy']
    }), 'utf8')

    const cliCalls: { file: string; args: readonly string[] }[] = []
    const winMgr = new LocalWindowsRemoteHostManager({
      platform: 'win32',
      dataDir: dir,
      stateFilePath: statePath,
      defaultExecutablePaths: [fakeExe],
      probeRunning: async () => false,
      execFile: async (file, args) => {
        cliCalls.push({ file, args })
        return { stdout: JSON.stringify({ serverFingerprintSha256: 'a'.repeat(64), pairingArmed: false }), stderr: '' }
      }
    })

    // M4: Default status has enabled=false when not registered/running
    const initial = await winMgr.getStatus()
    expect(initial.installed).toBe(true)
    expect(initial.enabled).toBe(false)
    expect(initial.running).toBe(false)

    // C1 / H-33: Reject raw executablePath over IPC in updatePolicy
    await expect(winMgr.updatePolicy({ executablePath: 'C:\\Windows\\System32\\cmd.exe' } as never)).rejects.toThrow()
    // H2: Reject non-loopback bind without allowLanBind
    await expect(winMgr.updatePolicy({ bindAddress: '10.0.0.5', allowLanBind: false })).rejects.toThrow(/Allow LAN/i)
    // H2: Reject invalid allowedRoots
    await expect(winMgr.updatePolicy({ allowedRoots: ['\\\\?\\C:\\ETL'] })).rejects.toThrow(/Invalid AllowedRoots/i)

    // H2: Valid update preserves ALL admin-configured fields in remote-host.policy.json
    await winMgr.updatePolicy({ port: 47922, allowedRoots: ['C:\\ETL\\Staging'] })
    const savedPolicy = JSON.parse(readFileSync(policyPath, 'utf8')) as Record<string, unknown>
    expect(savedPolicy.port).toBe(47922)
    expect(savedPolicy.blockedTargetHosts).toEqual(['169.254.169.254'])
    expect(savedPolicy.mappedUserSid).toBe('S-1-5-21-1001')
    expect(savedPolicy.maxStagedPayloadBytes).toBe(134217728)
    expect(savedPolicy.idleTimeoutSeconds).toBe(900)
    expect(savedPolicy.allowPrivateTargetHosts).toBe(false)
    expect(savedPolicy.ssisHostExecutablePath).toBe('C:\\Varia\\Varia.SsisHost.exe')
    expect(savedPolicy.allowedFileRoots).toEqual(['C:\\Legacy'])

    // H1: installMode rejects option injection & SYSTEM, accepts valid account, and sets enabled=true
    await expect(winMgr.installMode('windowsService', '--policy')).rejects.toThrow()
    await expect(winMgr.installMode('windowsService', 'NT AUTHORITY\\SYSTEM')).rejects.toThrow()
    const installed = await winMgr.installMode('windowsService', 'CORP\\svc-ssis$')
    expect(installed.enabled).toBe(true)
    expect(cliCalls.some(c => c.args[0] === '--install-service' && c.args[2] === 'CORP\\svc-ssis$')).toBe(true)

    // M1: Http2ProtocolTransport zeroes sensitive frame on sync write throw & runs onDispose only once
    const fakeStream = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      rstCode: 0,
      write: () => { throw new Error('sync write boom') },
      end: () => {},
      destroy: () => {}
    })
    const closeSessionSpy = vi.fn()
    const fakeSession = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      close: closeSessionSpy,
      destroy: () => {}
    })
    const onDisposeSpy = vi.fn()
    const h2Transport = new Http2ProtocolTransport({
      stream: fakeStream as never,
      session: fakeSession as never,
      closeSessionOnEnd: true,
      onDispose: onDisposeSpy
    })
    const sensitiveBuf = new Uint8Array([1, 2, 3, 4])
    expect(() => h2Transport.write(sensitiveBuf, () => sensitiveBuf.fill(0))).toThrow('sync write boom')
    expect([...sensitiveBuf]).toEqual([0, 0, 0, 0])
    fakeStream.emit('error', new Error('stream err'))
    fakeStream.emit('close')
    fakeSession.emit('close')
    expect(onDisposeSpy).toHaveBeenCalledTimes(1)
    expect(closeSessionSpy).toHaveBeenCalledTimes(1)

    // M2: SshTunnelRunner scrubs ANSI escape sequences & control chars from stderr
    const badChild = Object.assign(new EventEmitter(), {
      pid: 99123,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      kill: () => true
    })
    const scrubRunner = new SshTunnelRunner({
      spawn: (() => {
        setTimeout(() => {
          badChild.stderr.emit('data', '\x1b[31mHost key verification failed\x07\x1b[0m\r\n')
          badChild.exitCode = 255
          badChild.emit('close', 255, null)
        }, 10)
        return badChild as never
      }) as never,
      allocateLocalPort: async () => 54329,
      probeReady: async (_port, signal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
    })
    await expect(scrubRunner.open({ sshHost: 'win-etl-01', remotePort: 47921 }))
      .rejects.toThrow('SSH tunnel to win-etl-01 failed: Host key verification failed')

    // H7: SsisRemoteExtensionEditorService forwards unlocked packagePassword from session
    const seenParams: unknown[] = []
    const router = new SsisExecutionRouter()
    router.register({
      targetId: 'remote:pw-test',
      kind: 'remoteWindows',
      label: 'Test Remote',
      shortLabel: 'Test Remote',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:pw-test',
        kind: 'remoteWindows',
        label: 'Test Remote',
        available: true,
        os: 'win32',
        arch: 'x64',
        supports64Bit: true,
        supports32Bit: false,
        supportsDataViewers: true,
        supportsWinForms: false,
        remoteWinFormsModes: [],
        ssisBands: ['16.0']
      }),
      runExecution: async () => { throw new Error('unused') },
      resumeExecution: async () => { throw new Error('unused') },
      stopExecution: async () => { throw new Error('unused') },
      validatePackage: async () => { throw new Error('unused') },
      inspectExtension: async params => {
        seenParams.push(params)
        return {
          ok: true,
          status: 'succeeded',
          targetKind: 'task',
          targetName: 'SecureTask',
          reflectionMode: 'managedDts',
          categories: ['General'],
          properties: []
        }
      },
      applyExtensionProperties: async params => {
        seenParams.push(params)
        return {
          ok: true,
          status: 'succeeded',
          changed: false,
          changedCount: 0,
          validationOk: true,
          diagnostics: [],
          message: 'No changes.'
        }
      }
    })
    await router.selectTarget('remote:pw-test')
    const pwEditor = new SsisRemoteExtensionEditorService({
      session: {
        resolvePackageTarget: () => ({
          packageId: 'pkg-enc',
          projectId: 'proj-enc',
          canonicalRoot: '/tmp/trusted',
          canonicalPath: '/tmp/trusted/Enc.dtsx',
          relativePath: 'Enc.dtsx',
          targetServerVersion: 'SQLServer2022'
        }),
        getUnlockedProjectPassword: (pid: string) => pid === 'proj-enc' ? 'UnlockedSecret!42' : undefined,
        invokeBackend: async () => ({ packageName: 'Enc', packageXml: '<DTS:Executable />', cleanGitMode: true }),
        updatePackageMetadata: () => {}
      } as never,
      trust: { isTrusted: async () => true },
      router
    })
    await pwEditor.inspect({ packageId: 'pkg-enc', targetKind: 'task', taskName: 'SecureTask' })
    await pwEditor.apply({ packageId: 'pkg-enc', targetKind: 'task', taskName: 'SecureTask', updates: [{ name: 'Timeout', value: 30 }] })
    expect(seenParams).toHaveLength(2)
    expect((seenParams[0] as { packagePassword?: string }).packagePassword).toBe('UnlockedSecret!42')
    expect((seenParams[1] as { packagePassword?: string }).packagePassword).toBe('UnlockedSecret!42')

    // L3: RemoteHostRegistry.load() quarantines corrupt entries cleanly
    const corruptPath = join(dir, 'corrupt-hosts.json')
    writeFileSync(corruptPath, JSON.stringify({
      version: 1,
      hosts: [{ id: 'bad', encryptedPrivateKeyBase64: 'abc' }]
    }), 'utf8')
    const corruptReg = new RemoteHostRegistry({ filePath: corruptPath, cipher: testCipher() })
    const loadedSnap = await corruptReg.load()
    expect(loadedSnap.hosts).toHaveLength(0)

    // H5: openRpcStream times out cleanly if remote peer stalls response headers
    const stallCert = mintSelfSignedEcdsaCert('Stall Host')
    const stallServer = trackServer(createSecureServer({
      key: stallCert.keyPem,
      cert: stallCert.certPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: false,
      rejectUnauthorized: false
    }))
    stallServer.on('stream', (stream, headers) => {
      const p = String(headers[':path'] ?? '')
      if (p === '/v2/pair') {
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { csrPem: string }
          const issued = stallCert.signPublicKeySpki(extractSpkiFromCsrPem(body.csrPem), 'stall-client')
          stream.respond({ ':status': 200, 'content-type': 'application/json' })
          stream.end(JSON.stringify({
            ok: true,
            clientCertPem: issued.certPem,
            caCertPem: stallCert.certPem,
            thumbprintSha256: normalizeSha256Fingerprint(new X509Certificate(issued.certPem).fingerprint256),
            expiresAtUtc: new Date(Date.now() + 90 * 86_400_000).toISOString()
          }))
        })
        return
      }
      if (p === '/v2/capabilities') {
        stream.respond({ ':status': 200, 'content-type': 'application/json' })
        stream.end(JSON.stringify({ os: 'windows', arch: 'x64', mode: 'userSession', ssisBands: [] }))
        return
      }
      // Deliberately never respond to /v2/session to test H5 timeout!
    })
    await new Promise<void>(resolve => stallServer.listen(0, '127.0.0.1', resolve))
    const stallPort = (stallServer.address() as { port: number }).port
    const stallReg = new RemoteHostRegistry({ filePath: join(dir, 'stall.json'), cipher: testCipher() })
    const stallHost = await stallReg.pairHost({
      pairingUri: `varia-pair://127.0.0.1:${stallPort}?fp=${stallCert.fingerprintSha256}&token=SingleUseStallToken_123456`,
      transport: 'mtls'
    })
    await expect(stallReg.openRpcStream(stallHost.id, '16.0', 250)).rejects.toThrow(/Timed out waiting for remote SSIS session handshake/)
  })
})
