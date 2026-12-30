import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createSecureServer, type Http2SecureServer } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION, limits } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethods, type SsisHostProbeResult } from '../src/shared/ssis-host/methods'
import type { SsisExecutionEvent } from '../src/shared/ssis-studio/execution.ts'
import type { SsisRemoteWinFormsEvent } from '../src/shared/ssis-studio/remote-winforms.ts'
import type { SecretCipher } from '../src/main/secret-cipher'
import { SsisHostExecutionClient, type SsisHostExecutionTransport } from '../src/main/ssis-host/execution-client'
import { SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import { RemoteHostRegistry, connectPinnedHttp2 } from '../src/main/ssis-studio/remote-hosts'
import { RemoteWinFormsClient, type RdpProcessLike, type RemoteWinFormsClientDeps } from '../src/main/ssis-studio/remote-winforms-client'
import { RemoteWindowsExecutionProvider } from '../src/main/ssis-studio/remote-windows-provider'
import { SshTunnelRunner } from '../src/main/ssis-studio/ssh-tunnel'

const tempDirs: string[] = []
const activeServers: Http2SecureServer[] = []

async function makeTempDir(prefix = 'varia-ui133-main-ipc-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackServer(server: Http2SecureServer): Http2SecureServer {
  activeServers.push(server)
  return server
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

// Minimal self-signed DER X.509 v3 cert builder (copied from existing remote-host tests for self-contained mTLS tests).
function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let v = len
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}
function derSeq(...items: Buffer[]): Buffer { return derTag(0x30, Buffer.concat(items)) }
function derSet(...items: Buffer[]): Buffer { return derTag(0x31, Buffer.concat(items)) }
function derInt(val: Buffer | number): Buffer {
  let buf = typeof val === 'number' ? Buffer.from(val.toString(16).padStart(2, '0'), 'hex') : val
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) buf = buf.subarray(1)
  if ((buf[0]! & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0]), buf])
  return derTag(0x02, buf)
}
function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let n = parts[i]!
    const enc: number[] = [n & 0x7f]
    n >>= 7
    while (n > 0) {
      enc.unshift((n & 0x7f) | 0x80)
      n >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}
function derUtf8(str: string): Buffer { return derTag(0x0c, Buffer.from(str, 'utf8')) }
function derBitString(content: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0]), content])) }
function derOctetString(content: Buffer): Buffer { return derTag(0x04, content) }
function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear()).slice(-2)
  const pad = (n: number) => String(n).padStart(2, '0')
  return derTag(0x17, Buffer.from(`${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`, 'ascii'))
}
function derName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))))
}
function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

async function mintCaAndLeaves(caCn: string) {
  const { createSign } = await import('node:crypto')
  const caPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const caSpki = caPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))
  const now = new Date(Date.now() - 60_000)
  const later = new Date(Date.now() + 86_400_000 * 30)

  const signCert = (subjectCn: string, spki: Buffer, serial: number, isCa: boolean): { certPem: string; fingerprintSha256: string } => {
    const extensions = isCa
      ? derSeq(derSeq(derOid('2.5.29.19'), derTag(0x01, Buffer.from([0xff])), derOctetString(derSeq(derTag(0x01, Buffer.from([0xff]))))))
      : derSeq(
        derSeq(derOid('2.5.29.19'), derOctetString(derSeq())),
        derSeq(derOid('2.5.29.17'), derOctetString(derSeq(derTag(0x82, Buffer.from('localhost', 'ascii')), derTag(0x87, Buffer.from([127, 0, 0, 1])))))
      )
    const tbs = derSeq(
      derTag(0xa0, derInt(2)),
      derInt(serial),
      sigAlg,
      derName(caCn),
      derSeq(derUtcTime(now), derUtcTime(later)),
      derName(subjectCn),
      spki,
      derTag(0xa3, extensions)
    )
    const signer = createSign('sha256')
    signer.update(tbs)
    const sig = signer.sign(caPair.privateKey)
    const certDer = derSeq(tbs, sigAlg, derBitString(sig))
    const certPem = derToPem('CERTIFICATE', certDer)
    const fp = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
    return { certPem, fingerprintSha256: fp }
  }

  const ca = signCert(caCn, caSpki, 1, true)
  let nextSerial = 2
  const mintLeaf = (cn: string) => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const signed = signCert(cn, spki, nextSerial++, false)
    return {
      certPem: signed.certPem,
      keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      fingerprintSha256: signed.fingerprintSha256
    }
  }
  return { caCertPem: ca.certPem, mintLeaf }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeFakeChild() {
  const killedSignals: string[] = []
  const fakeChild = new EventEmitter() as EventEmitter & {
    pid: number
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stderr: EventEmitter & { setEncoding: () => void }
    kill: (sig?: string) => boolean
  }
  fakeChild.pid = 88001
  fakeChild.exitCode = null
  fakeChild.signalCode = null
  fakeChild.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} })
  fakeChild.kill = (sig = 'SIGTERM') => {
    killedSignals.push(sig)
    fakeChild.exitCode = 0
    fakeChild.signalCode = sig as NodeJS.Signals
    fakeChild.emit('close', null, sig)
    return true
  }
  return { fakeChild, killedSignals }
}

function makeTestCipher(overrides?: Partial<SecretCipher>): SecretCipher {
  return {
    state: async () => ({ available: true, backend: 'test' }),
    encrypt: async text => Buffer.from(`enc:${text}`, 'utf8'),
    decrypt: async buf => {
      const s = buf.toString('utf8')
      return { text: s.startsWith('enc:') ? s.slice(4) : s, reEncrypt: false }
    },
    ...overrides
  }
}

describe('UI-522 (#1750): SshTunnelRunner and RemoteWindowsExecutionProvider teardown & band switch guards', () => {
  it('SshTunnelRunner.closeAll() cancels an in-flight open() during port allocation without spawning ssh and remains reusable', async () => {
    const portGate = deferred<number>()
    let spawnCount = 0
    let allocateCount = 0
    const runner = new SshTunnelRunner({
      spawn: (() => {
        spawnCount++
        return makeFakeChild().fakeChild as never
      }) as never,
      allocateLocalPort: () => {
        allocateCount++
        return allocateCount === 1 ? portGate.promise : Promise.resolve(54402)
      },
      probeReady: async () => {}
    })

    const opening = runner.open({ sshHost: 'win-etl-01', sshUser: 'dev', remotePort: 47921 })
    await runner.closeAll()
    portGate.resolve(54401)

    await expect(opening).rejects.toThrow(/closed while opening/i)
    expect(spawnCount).toBe(0)
    expect(runner.activeCount).toBe(0)

    // Runner must still work cleanly for a subsequent open after closeAll (e.g. renderer reload).
    const nextTunnel = await runner.open({ sshHost: 'win-etl-01', sshUser: 'dev', remotePort: 47921 })
    expect(nextTunnel.localPort).toBe(54402)
    expect(spawnCount).toBe(1)
    expect(runner.activeCount).toBe(1)
    await runner.closeAll()
    expect(runner.activeCount).toBe(0)
  })

  it('SshTunnelRunner.closeAll() aborts an in-flight probeReady and kills the spawned ssh process even if probeReady resolves simultaneously', async () => {
    const { fakeChild, killedSignals } = makeFakeChild()
    const probeStarted = deferred<void>()
    const probeRelease = deferred<void>()
    let sawAbort = false

    const runner = new SshTunnelRunner({
      spawn: (() => fakeChild as never) as never,
      allocateLocalPort: async () => 54410,
      probeReady: async (_port, signal) => {
        signal.addEventListener('abort', () => { sawAbort = true })
        probeStarted.resolve()
        await probeRelease.promise
      }
    })

    const opening = runner.open({ sshHost: 'win-etl-02', sshUser: 'dev', remotePort: 47921 })
    await probeStarted.promise

    const closing = runner.closeAll()
    // Even if probeReady resolves instead of rejecting on abort, open() MUST reject and never return the closed tunnel.
    probeRelease.resolve()
    await closing

    await expect(opening).rejects.toThrow(/SSH tunnel to win-etl-02 failed/i)
    expect(sawAbort).toBe(true)
    expect(killedSignals).toContain('SIGTERM')
    expect(runner.activeCount).toBe(0)
  })

  it('RemoteWindowsExecutionProvider.stop() and restart() clean up an in-flight openRpcStream() instead of leaking an orphan session', async () => {
    const openGate = deferred<{ session: unknown; stream: unknown; cleanup: () => Promise<void> }>()
    const destroyStream = vi.fn()
    const closeSession = vi.fn()
    const cleanup = vi.fn(async () => {})

    const fakeRegistry = {
      getProfileView: () => ({
        id: 'host-stop',
        targetId: 'remote:host-stop',
        label: 'WinHost',
        host: '127.0.0.1',
        port: 47921,
        transport: 'mtls' as const,
        serverFingerprintSha256: 'a'.repeat(64),
        clientThumbprintSha256: 'b'.repeat(64),
        pairedAtUtc: new Date().toISOString(),
        certExpiresAtUtc: new Date(Date.now() + 86_400_000).toISOString(),
        status: 'connected' as const
      }),
      openRpcStream: vi.fn(() => openGate.promise)
    } as unknown as RemoteHostRegistry

    const provider = new RemoteWindowsExecutionProvider('host-stop', fakeRegistry)
    const inFlight = provider.probe('16.0')
    await provider.stop()

    openGate.resolve({
      session: { closed: false, destroyed: false, close: closeSession },
      stream: { destroy: destroyStream },
      cleanup
    })

    await expect(inFlight).rejects.toThrow(/closing/i)
    expect(destroyStream).toHaveBeenCalledTimes(1)
    expect(closeSession).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)

    // Repeat for restart() as well.
    const openGate2 = deferred<{ session: unknown; stream: unknown; cleanup: () => Promise<void> }>()
    const destroyStream2 = vi.fn()
    const closeSession2 = vi.fn()
    const cleanup2 = vi.fn(async () => {})
    ;(fakeRegistry.openRpcStream as ReturnType<typeof vi.fn>).mockImplementationOnce(() => openGate2.promise)

    const inFlight2 = provider.probe('16.0')
    await provider.restart()
    openGate2.resolve({
      session: { closed: false, destroyed: false, close: closeSession2 },
      stream: { destroy: destroyStream2 },
      cleanup: cleanup2
    })

    await expect(inFlight2).rejects.toThrow(/closing/i)
    expect(destroyStream2).toHaveBeenCalledTimes(1)
    expect(closeSession2).toHaveBeenCalledTimes(1)
    expect(cleanup2).toHaveBeenCalledTimes(1)
  })

  it('RemoteWindowsExecutionProvider refuses band switch with SSIS_HOST_BAND_BUSY while remote exec.run or winforms.open is active, then switches cleanly once idle', async () => {
    const pki = await mintCaAndLeaves('Varia Band Test CA')
    const serverLeaf = pki.mintLeaf('Varia Remote Server')
    const clientLeaf = pki.mintLeaf('Varia Client')

    const seenBands: string[] = []
    let finishExec: (() => void) | undefined
    let finishWinForms: (() => void) | undefined
    const execStarted = deferred<void>()
    const winFormsStarted = deferred<void>()

    const h2Server = trackServer(createSecureServer({
      key: serverLeaf.keyPem,
      cert: serverLeaf.certPem,
      ca: pki.caCertPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true
    }))

    h2Server.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      if (!path.startsWith('/v2/session')) {
        stream.respond({ ':status': 404 })
        stream.end()
        return
      }
      const query = path.includes('?') ? new URLSearchParams(path.slice(path.indexOf('?') + 1)) : new URLSearchParams()
      seenBands.push(query.get('band') ?? 'default')
      stream.respond({ ':status': 200, 'content-type': 'application/x-varia-protocol-v2' })
      stream.on('end', () => { if (!stream.writableEnded) stream.end() })
      const parser = new FrameParser({ maxBody: limits.requestBody, direction: 'toBackend' })
      stream.on('data', (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          if (frame.oversize) continue
          if (frame.kind === FrameKind.HELLO) {
            const hello = decodeControl(frame.body) as { generation: number }
            stream.write(encodeFrame(FrameKind.HELLO, 0, 0, encodeControl({
              version: PROTOCOL_VERSION,
              generation: hello.generation,
              pid: 5600,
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
                  bands: [
                    { band: '15.0', sqlVersion: '2019', installed: true },
                    { band: '16.0', sqlVersion: '2022', installed: true }
                  ]
                }
              })))
            } else if (req.method === 'ssisHost.exec.run') {
              finishExec = () => {
                stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                  result: {
                    ok: true,
                    status: 'succeeded',
                    elapsedMs: 12,
                    ssisHostPid: 5600,
                    errorCount: 0,
                    warningCount: 0,
                    droppedEvents: 0,
                    skippedExecutableIds: [],
                    message: 'Completed'
                  }
                })))
              }
              execStarted.resolve()
            } else if (req.method === 'ssisHost.winforms.open') {
              finishWinForms = () => {
                stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                  result: { changed: false, cancelled: true, dialogResult: 'Cancel' }
                })))
              }
              winFormsStarted.resolve()
            }
          }
        }
      })
    })

    await new Promise<void>(resolve => h2Server.listen(0, '127.0.0.1', resolve))
    const port = (h2Server.address() as { port: number }).port

    const fakeRegistry = {
      getProfileView: () => ({
        id: 'host-band',
        targetId: 'remote:host-band',
        label: 'WinHost',
        host: '127.0.0.1',
        port,
        transport: 'mtls' as const,
        serverFingerprintSha256: serverLeaf.fingerprintSha256,
        clientThumbprintSha256: clientLeaf.fingerprintSha256,
        pairedAtUtc: new Date().toISOString(),
        certExpiresAtUtc: new Date(Date.now() + 86_400_000).toISOString(),
        status: 'connected' as const
      }),
      openRpcStream: async (_hostId: string, targetBand?: string) => {
        const session = await connectPinnedHttp2({
          host: '127.0.0.1',
          port,
          serverFingerprintSha256: serverLeaf.fingerprintSha256,
          clientCertPem: clientLeaf.certPem,
          clientKeyPem: clientLeaf.keyPem,
          caCertPem: pki.caCertPem
        })
        const query = targetBand ? `?band=${encodeURIComponent(targetBand)}` : ''
        const stream = session.request({ ':method': 'POST', ':path': `/v2/session${query}`, 'content-type': 'application/x-varia-protocol-v2' })
        return {
          session,
          stream,
          cleanup: async () => {
            try { stream.close() } catch { /* ignore */ }
            try { session.close() } catch { /* ignore */ }
          }
        }
      }
    } as unknown as RemoteHostRegistry

    const provider = new RemoteWindowsExecutionProvider('host-band', fakeRegistry)
    try {
      // 1. Active exec.run on band 16.0 blocks switch to band 15.0 without killing the run.
      const runPromise = provider.runExecution({
        trusted: true,
        runId: 'run-band-guard',
        kind: 'package',
        scope: 'package',
        packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
        targetBand: '16.0'
      })
      await execStarted.promise
      expect(provider.hasActiveExecution).toBe(true)
      expect(provider.hasActiveBandOperation).toBe(true)

      await expect(provider.probe('15.0')).rejects.toMatchObject({ code: 'SSIS_HOST_BAND_BUSY' })
      expect(seenBands).toEqual(['16.0'])

      finishExec!()
      const runRes = await runPromise
      expect(runRes.status).toBe('succeeded')
      expect(provider.hasActiveBandOperation).toBe(false)

      // 2. Active winforms.open on band 16.0 also blocks switch to band 15.0.
      const wfPromise = provider.openWinForms({
        sessionId: 'wf-band-guard',
        targetKind: 'task',
        targetBand: '16.0',
        packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
        stream: true
      })
      await winFormsStarted.promise
      expect(provider.hasActiveBandOperation).toBe(true)

      await expect(provider.probe('15.0')).rejects.toMatchObject({ code: 'SSIS_HOST_BAND_BUSY' })
      expect(seenBands).toEqual(['16.0'])

      finishWinForms!()
      const wfRes = await wfPromise
      expect(wfRes.cancelled).toBe(true)

      // 3. Once idle, band switch to 15.0 succeeds cleanly.
      const probe15 = await provider.probe('15.0')
      expect(probe15.supported).toBe(true)
      expect(seenBands).toEqual(['16.0', '15.0'])
    } finally {
      await provider.stop()
    }
  })
})

describe('UI-524 (#1752): RemoteHostRegistry async operations vs removeHost() concurrency', () => {
  it('decryptCredentials() with reEncrypt does not resurrect a host removed mid-encrypt', async () => {
    const dir = await makeTempDir('varia-rh-decrypt-')
    const storePath = join(dir, 'ssis-remote-hosts.json')
    const pki = await mintCaAndLeaves('Varia Decrypt Race CA')
    const serverLeaf = pki.mintLeaf('server')
    const clientLeaf = pki.mintLeaf('client')

    const encryptGate = deferred<Buffer>()
    const encryptStarted = deferred<void>()
    let encryptCall = 0

    const cipher = makeTestCipher({
      decrypt: async buf => {
        const s = buf.toString('utf8')
        return { text: s.startsWith('enc:') ? s.slice(4) : s, reEncrypt: true }
      },
      encrypt: async text => {
        encryptCall++
        if (encryptCall === 1) return Buffer.from(`enc:${text}`, 'utf8')
        encryptStarted.resolve()
        return encryptGate.promise
      }
    })

    // Seed a valid host file directly via initial write through registry load.
    const hostId = 'host-race-decrypt'
    const { writeFile } = await import('node:fs/promises')
    const encryptedBuf = await cipher.encrypt(clientLeaf.keyPem)
    await writeFile(storePath, JSON.stringify({
      version: 1,
      hosts: [{
        id: hostId,
        label: 'RaceHost',
        host: '127.0.0.1',
        port: 47921,
        transport: 'mtls',
        serverFingerprintSha256: serverLeaf.fingerprintSha256,
        clientCertPem: clientLeaf.certPem,
        caCertPem: pki.caCertPem,
        encryptedPrivateKeyBase64: encryptedBuf.toString('base64'),
        clientThumbprintSha256: clientLeaf.fingerprintSha256,
        pairedAtUtc: new Date().toISOString(),
        certExpiresAtUtc: new Date(Date.now() + 86_400_000 * 60).toISOString(),
        status: 'connected'
      }]
    }), 'utf8')

    const registry = new RemoteHostRegistry({ filePath: storePath, cipher })
    await registry.load()
    expect(registry.getProfileView(hostId)).toBeDefined()

    const decryptPromise = registry.decryptCredentials(hostId)
    await encryptStarted.promise

    // Remove the host while reEncrypt's cipher.encrypt is in flight.
    expect(await registry.removeHost(hostId)).toBe(true)
    encryptGate.resolve(Buffer.from('enc:new-ciphertext', 'utf8'))

    await expect(decryptPromise).rejects.toThrow(/removed/i)
    expect(registry.getProfileView(hostId)).toBeUndefined()

    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { hosts: unknown[] }
    expect(persisted.hosts).toEqual([])
  })

  it('probeCapabilities() and renewCertificate() fail cleanly without TypeError or resurrecting a host removed mid-flight', async () => {
    const dir = await makeTempDir('varia-rh-probe-renew-')
    const storePath = join(dir, 'ssis-remote-hosts.json')
    const pki = await mintCaAndLeaves('Varia Probe Renew Race CA')
    const serverLeaf = pki.mintLeaf('server')
    const clientLeaf = pki.mintLeaf('client')
    const renewedLeaf = pki.mintLeaf('client-renewed')

    const capsEntered = deferred<void>()
    const capsRelease = deferred<void>()
    const renewEntered = deferred<void>()
    const renewRelease = deferred<void>()

    const h2Server = trackServer(createSecureServer({
      key: serverLeaf.keyPem,
      cert: serverLeaf.certPem,
      ca: pki.caCertPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true
    }))

    h2Server.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      if (path === '/v2/capabilities') {
        capsEntered.resolve()
        void capsRelease.promise.then(() => {
          stream.respond({ ':status': 200, 'content-type': 'application/json' })
          stream.end(JSON.stringify({
            ok: true,
            mode: 'userSession',
            os: 'win32',
            arch: 'x64',
            machineName: 'WIN-ETL-01',
            installedSsisBands: ['16.0']
          }))
        })
        return
      }
      if (path === '/v2/renew') {
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => {
          renewEntered.resolve()
          void renewRelease.promise.then(() => {
            stream.respond({ ':status': 200, 'content-type': 'application/json' })
            stream.end(JSON.stringify({
              ok: true,
              clientCertPem: renewedLeaf.certPem,
              caCertPem: pki.caCertPem,
              thumbprintSha256: renewedLeaf.fingerprintSha256,
              expiresAtUtc: new Date(Date.now() + 86_400_000 * 180).toISOString()
            }))
          })
        })
        return
      }
      stream.respond({ ':status': 404 })
      stream.end()
    })

    await new Promise<void>(resolve => h2Server.listen(0, '127.0.0.1', resolve))
    const port = (h2Server.address() as { port: number }).port

    const cipher = makeTestCipher()
    const encryptedKey = (await cipher.encrypt(clientLeaf.keyPem)).toString('base64')
    const { writeFile } = await import('node:fs/promises')
    const makeRecord = (id: string) => ({
      id,
      label: `127.0.0.1:${port}`,
      host: '127.0.0.1',
      port,
      transport: 'mtls' as const,
      serverFingerprintSha256: serverLeaf.fingerprintSha256,
      clientCertPem: clientLeaf.certPem,
      caCertPem: pki.caCertPem,
      encryptedPrivateKeyBase64: encryptedKey,
      clientThumbprintSha256: clientLeaf.fingerprintSha256,
      pairedAtUtc: new Date().toISOString(),
      certExpiresAtUtc: new Date(Date.now() + 86_400_000 * 60).toISOString(),
      status: 'connected' as const
    })

    await writeFile(storePath, JSON.stringify({
      version: 1,
      hosts: [makeRecord('host-probe-race'), makeRecord('host-renew-race')]
    }), 'utf8')

    const registry = new RemoteHostRegistry({ filePath: storePath, cipher })
    await registry.load()

    // 1. Race probeCapabilities() with removeHost().
    const probePromise = registry.probeCapabilities('host-probe-race')
    await capsEntered.promise
    expect(await registry.removeHost('host-probe-race')).toBe(true)
    capsRelease.resolve()

    const probeErr: unknown = await probePromise.then(() => undefined, e => e)
    expect(probeErr).toBeInstanceOf(Error)
    expect(probeErr).not.toBeInstanceOf(TypeError)
    expect((probeErr as Error).message).toMatch(/removed/i)
    expect(registry.getProfileView('host-probe-race')).toBeUndefined()

    // 2. Race renewCertificate() with removeHost().
    const renewPromise = registry.renewCertificate('host-renew-race')
    await renewEntered.promise
    expect(await registry.removeHost('host-renew-race')).toBe(true)
    renewRelease.resolve()

    const renewErr: unknown = await renewPromise.then(() => undefined, e => e)
    expect(renewErr).toBeInstanceOf(Error)
    expect(renewErr).not.toBeInstanceOf(TypeError)
    expect((renewErr as Error).message).toMatch(/removed/i)
    expect(registry.getProfileView('host-renew-race')).toBeUndefined()

    const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { hosts: unknown[] }
    expect(persisted.hosts).toEqual([])
  })

  it('openRpcStream() tears down the stream and rejects when removeHost() runs during HTTP/2 header wait', async () => {
    const dir = await makeTempDir('varia-rh-stream-race-')
    const storePath = join(dir, 'ssis-remote-hosts.json')
    const pki = await mintCaAndLeaves('Varia Stream Race CA')
    const serverLeaf = pki.mintLeaf('server')
    const clientLeaf = pki.mintLeaf('client')

    const sessionEntered = deferred<void>()
    const sessionRelease = deferred<void>()
    const streamClosedOnServer = deferred<void>()

    const h2Server = trackServer(createSecureServer({
      key: serverLeaf.keyPem,
      cert: serverLeaf.certPem,
      ca: pki.caCertPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true
    }))

    h2Server.on('stream', (stream, headers) => {
      const path = String(headers[':path'] ?? '')
      if (path.startsWith('/v2/session')) {
        stream.once('close', () => streamClosedOnServer.resolve())
        sessionEntered.resolve()
        void sessionRelease.promise.then(() => {
          stream.respond({ ':status': 200, 'content-type': 'application/x-varia-protocol-v2' })
        })
        return
      }
      stream.respond({ ':status': 404 })
      stream.end()
    })

    await new Promise<void>(resolve => h2Server.listen(0, '127.0.0.1', resolve))
    const port = (h2Server.address() as { port: number }).port

    const cipher = makeTestCipher()
    const encryptedKey = (await cipher.encrypt(clientLeaf.keyPem)).toString('base64')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(storePath, JSON.stringify({
      version: 1,
      hosts: [{
        id: 'host-stream-race',
        label: 'StreamHost',
        host: '127.0.0.1',
        port,
        transport: 'mtls',
        serverFingerprintSha256: serverLeaf.fingerprintSha256,
        clientCertPem: clientLeaf.certPem,
        caCertPem: pki.caCertPem,
        encryptedPrivateKeyBase64: encryptedKey,
        clientThumbprintSha256: clientLeaf.fingerprintSha256,
        pairedAtUtc: new Date().toISOString(),
        certExpiresAtUtc: new Date(Date.now() + 86_400_000 * 60).toISOString(),
        status: 'connected'
      }]
    }), 'utf8')

    const registry = new RemoteHostRegistry({ filePath: storePath, cipher })
    await registry.load()

    const openPromise = registry.openRpcStream('host-stream-race', '16.0')
    await sessionEntered.promise
    expect(await registry.removeHost('host-stream-race')).toBe(true)
    sessionRelease.resolve()

    await expect(openPromise).rejects.toThrow(/removed/i)
    await streamClosedOnServer.promise
  })

  it('decryptCredentials() never pairs a concurrently renewed clientCertPem with the older decrypted private key', async () => {
    const dir = await makeTempDir('varia-rh-certkey-pair-')
    const storePath = join(dir, 'ssis-remote-hosts.json')
    const pki = await mintCaAndLeaves('Varia CertKey Pair CA')
    const serverLeaf = pki.mintLeaf('server')
    const oldLeaf = pki.mintLeaf('client-old')
    const newLeaf = pki.mintLeaf('client-new')

    const decryptEntered = deferred<void>()
    const decryptGate = deferred<{ text: string; reEncrypt: boolean }>()
    let decryptCount = 0

    const h2Server = trackServer(createSecureServer({
      key: serverLeaf.keyPem,
      cert: serverLeaf.certPem,
      ca: pki.caCertPem,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true
    }))
    h2Server.on('stream', (stream, headers) => {
      if (String(headers[':path'] ?? '') === '/v2/renew') {
        stream.on('data', () => {})
        stream.on('end', () => {
          stream.respond({ ':status': 200, 'content-type': 'application/json' })
          stream.end(JSON.stringify({
            ok: true,
            clientCertPem: newLeaf.certPem,
            caCertPem: pki.caCertPem,
            thumbprintSha256: newLeaf.fingerprintSha256,
            expiresAtUtc: new Date(Date.now() + 86_400_000 * 180).toISOString()
          }))
        })
        return
      }
      stream.respond({ ':status': 404 })
      stream.end()
    })
    await new Promise<void>(resolve => h2Server.listen(0, '127.0.0.1', resolve))
    const port = (h2Server.address() as { port: number }).port

    const cipher = makeTestCipher({
      decrypt: async buf => {
        decryptCount++
        const raw = buf.toString('utf8')
        const plain = raw.startsWith('enc:') ? raw.slice(4) : raw
        if (decryptCount === 1) {
          decryptEntered.resolve()
          return decryptGate.promise
        }
        return { text: plain, reEncrypt: false }
      }
    })

    const encryptedOldKey = (await cipher.encrypt(oldLeaf.keyPem)).toString('base64')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(storePath, JSON.stringify({
      version: 1,
      hosts: [{
        id: 'host-cert-race',
        label: 'CertHost',
        host: '127.0.0.1',
        port,
        transport: 'mtls',
        serverFingerprintSha256: serverLeaf.fingerprintSha256,
        clientCertPem: oldLeaf.certPem,
        caCertPem: pki.caCertPem,
        encryptedPrivateKeyBase64: encryptedOldKey,
        clientThumbprintSha256: oldLeaf.fingerprintSha256,
        pairedAtUtc: new Date().toISOString(),
        certExpiresAtUtc: new Date(Date.now() + 86_400_000 * 60).toISOString(),
        status: 'connected'
      }]
    }), 'utf8')

    const registry = new RemoteHostRegistry({ filePath: storePath, cipher })
    await registry.load()

    const slowDecrypt = registry.decryptCredentials('host-cert-race')
    await decryptEntered.promise

    // Complete renewCertificate() while slowDecrypt is suspended inside cipher.decrypt().
    const renewedView = await registry.renewCertificate('host-cert-race')
    expect(renewedView.clientThumbprintSha256).toBe(newLeaf.fingerprintSha256)

    decryptGate.resolve({ text: oldLeaf.keyPem, reEncrypt: false })
    const result = await slowDecrypt
    // Returned cert MUST match the decrypted oldLeaf.keyPem, never the renewed newLeaf.certPem!
    expect(result.clientKeyPem).toBe(oldLeaf.keyPem)
    expect(result.record.clientCertPem).toBe(oldLeaf.certPem)
    expect(result.record.clientThumbprintSha256).toBe(oldLeaf.fingerprintSha256)
  })
})

describe('UI-525 (#1753): SsisHostExecutionClient.reset() and RemoteWinFormsClient.cleanupAll() invalidate in-flight async setups', () => {
  it('SsisHostExecutionClient.reset() cancels in-flight start() awaiting host.probe() and allows re-running the same package afterward', async () => {
    const probeGate = deferred<SsisHostProbeResult>()
    let probeCall = 0
    const runExecution = vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 5,
      ssisHostPid: 4242,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      skippedExecutableIds: [],
      message: 'ok'
    }))
    const stageSnapshot = vi.fn(async () => ({ stageId: 'st-1', generation: 1, bytes: 10, sha256: '0'.repeat(64) }))
    const host: SsisHostExecutionTransport = {
      supported: true,
      probe: async () => {
        probeCall++
        if (probeCall === 1) return probeGate.promise
        return {
          supported: true,
          arch: 'x64',
          runtime: '.NET Framework 4.8',
          dpapiAvailable: true,
          staReady: true,
          bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
        }
      },
      stageSnapshot,
      runExecution,
      resumeExecution: async ({ runId }) => ({ runId, resumed: true, found: true }),
      stopExecution: async ({ runId }) => ({ runId, stopped: true, found: false }),
      cancel: () => {},
      stop: async () => {}
    }

    const client = new SsisHostExecutionClient({ host })
    const start1 = client.start({
      trusted: true,
      packageId: 'pkg-1',
      packageName: 'Package.dtsx',
      scope: 'package',
      targetBand: '16.0',
      packageXml: '<DTS:Executable />'
    })

    // Reset while probe() is still pending.
    await client.reset()

    // A new start() for the SAME packageId after reset must NOT be blocked by the stale startingPackages entry.
    const start2 = await client.start({
      trusted: true,
      packageId: 'pkg-1',
      packageName: 'Package.dtsx',
      scope: 'package',
      targetBand: '16.0',
      packageXml: '<DTS:Executable />'
    })
    expect(start2.supported).toBe(true)

    // Now resolve the stale first probe: start1 must abort cleanly without starting another run or clobbering start2.
    probeGate.resolve({
      supported: true,
      arch: 'x64',
      runtime: '.NET Framework 4.8',
      dpapiAvailable: true,
      staReady: true,
      bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
    })
    const res1 = await start1
    expect(res1).toMatchObject({ supported: false, reason: 'host-unavailable' })
    expect(runExecution).toHaveBeenCalledTimes(1)
  })

  it('SsisHostExecutionClient.reset() during chunked stageSnapshot() aborts the stage and never calls runExecution()', async () => {
    const stageGate = deferred<{ stageId: string; generation: number; bytes: number; sha256: string }>()
    const stageStarted = deferred<void>()
    const abortStage = vi.fn(async () => {})
    const runExecution = vi.fn()
    const events: SsisExecutionEvent[] = []

    const host: SsisHostExecutionTransport = {
      supported: true,
      probe: async () => ({
        supported: true,
        arch: 'x64',
        runtime: '.NET Framework 4.8',
        dpapiAvailable: true,
        staReady: true,
        bands: [{ band: '16.0', sqlVersion: '2022', installed: true }]
      }),
      stageSnapshot: async () => {
        stageStarted.resolve()
        return stageGate.promise
      },
      abortStage,
      runExecution: runExecution as unknown as SsisHostExecutionTransport['runExecution'],
      resumeExecution: async ({ runId }) => ({ runId, resumed: false, found: false }),
      stopExecution: async ({ runId }) => ({ runId, stopped: false, found: false }),
      cancel: () => {},
      stop: async () => {}
    }

    const client = new SsisHostExecutionClient({
      host,
      inlineThresholdBytes: 4,
      stopGraceMs: 50,
      onEvent: ev => events.push(ev)
    })

    const started = await client.start({
      trusted: true,
      packageId: 'pkg-stage',
      packageName: 'Big.dtsx',
      scope: 'package',
      targetBand: '16.0',
      packageXml: '<DTS:Executable>large payload</DTS:Executable>'
    })
    expect(started.supported).toBe(true)
    await stageStarted.promise

    const resetting = client.reset()
    stageGate.resolve({ stageId: 'stage-abort-me', generation: 7, bytes: 42, sha256: 'a'.repeat(64) })
    await resetting

    expect(abortStage).toHaveBeenCalledWith('stage-abort-me', { generation: 7 })
    expect(runExecution).not.toHaveBeenCalled()
    expect(client.getActiveRuns()).toHaveLength(0)
    expect(events.some(e => e.type === 'completed' && e.status === 'cancelled')).toBe(true)
  })

  function makeWinFormsClientFixture(overrides: {
    trust?: RemoteWinFormsClientDeps['trust']
    createRemoteAppSession?: RemoteWinFormsClientDeps['registry']['createRemoteAppSession']
    awaitRemoteAppSession?: RemoteWinFormsClientDeps['registry']['awaitRemoteAppSession']
    stageSnapshot?: ISsisExecutionProvider['stageSnapshot']
    abortStage?: ISsisExecutionProvider['abortStage']
    openWinForms?: ISsisExecutionProvider['openWinForms']
    spawnRdpClient?: RemoteWinFormsClientDeps['spawnRdpClient']
    tempRootDir?: string
    modes?: readonly ('embedded-stream' | 'rdp-remoteapp')[]
    onEvent?: (ev: SsisRemoteWinFormsEvent) => void
  }) {
    const provider: ISsisExecutionProvider = {
      targetId: 'remote:host-wf',
      kind: 'remoteWindows',
      label: 'Remote WinHost',
      shortLabel: 'WinHost',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:host-wf',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        installedProviders: ['OLEDB'],
        supportsWindowsAuth: true,
        supportsMsdtc: true,
        supportsUnixOdbc: false,
        remoteWinFormsModes: overrides.modes ?? ['embedded-stream', 'rdp-remoteapp'],
        latencyMs: 5
      }),
      stageSnapshot: overrides.stageSnapshot,
      abortStage: overrides.abortStage,
      openWinForms: overrides.openWinForms,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    const router = new SsisExecutionRouter()
    router.register(provider)

    const session: RemoteWinFormsClientDeps['session'] = {
      resolvePackageTarget: packageId => ({
        packageId,
        packageName: 'Pkg.dtsx',
        canonicalRoot: '/tmp/ws',
        canonicalPath: '/tmp/ws/Pkg.dtsx',
        targetServerVersion: 'SQLServer2022'
      }) as never,
      invokeBackend: (async () => ({
        packageName: 'Pkg.dtsx',
        protectionLevel: '0',
        cleanGitMode: false,
        packageXml: '<DTS:Executable DTS:ProtectionLevel="0" />',
        fileSha256: '0'.repeat(64)
      })) as never,
      updatePackageMetadata: vi.fn() as never
    }

    const client = new RemoteWinFormsClient({
      session,
      trust: overrides.trust ?? { isTrusted: async () => true },
      router,
      registry: {
        createRemoteAppSession: overrides.createRemoteAppSession ?? (vi.fn() as never),
        awaitRemoteAppSession: overrides.awaitRemoteAppSession ?? (vi.fn() as never),
        getProfileView: () => undefined
      },
      platform: 'win32',
      tempRootDir: overrides.tempRootDir,
      spawnRdpClient: overrides.spawnRdpClient,
      onEvent: overrides.onEvent
    })

    return { client, provider }
  }

  it('RemoteWinFormsClient.cleanupAll() aborts in-flight Tier 2B createRemoteAppSession() and NEVER spawns mstsc.exe or writes a .rdp file', async () => {
    const tempRoot = await makeTempDir('varia-rdp-race-')
    const createGate = deferred<{
      sessionId: string
      expiresAtUtc: string
      rdpHost: string
      rdpPort: number
      remoteAppAlias: string
      pipeName: string
    }>()
    const createStarted = deferred<void>()
    const awaitRemoteAppSession = vi.fn()
    const spawnRdpClient = vi.fn<() => RdpProcessLike>()

    const { client } = makeWinFormsClientFixture({
      modes: ['rdp-remoteapp'],
      tempRootDir: tempRoot,
      createRemoteAppSession: async () => {
        createStarted.resolve()
        return createGate.promise
      },
      awaitRemoteAppSession: awaitRemoteAppSession as never,
      spawnRdpClient: spawnRdpClient as never
    })

    const openPromise = client.open({
      packageId: 'pkg-rdp',
      targetKind: 'task',
      taskName: 'Execute SQL',
      mode: 'rdp-remoteapp',
      targetId: 'remote:host-wf'
    })
    await createStarted.promise

    await client.cleanupAll()
    createGate.resolve({
      sessionId: 'sess_abcdef1234567890',
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'win-rds-01.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaWinForms',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    })

    await expect(openPromise).rejects.toThrow(/canceled/i)
    expect(spawnRdpClient).not.toHaveBeenCalled()
    expect(awaitRemoteAppSession).not.toHaveBeenCalled()
    expect(client.activeSessionCount).toBe(0)
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('RemoteWinFormsClient.cleanupAll() aborts in-flight Tier 2A stageSnapshot() and calls abortStage without launching openWinForms', async () => {
    const stageGate = deferred<{ stageId: string; generation: number; bytes: number; sha256: string }>()
    const stageStarted = deferred<void>()
    const abortStage = vi.fn(async () => {})
    const openWinForms = vi.fn()

    const bigXml = '<DTS:Executable DTS:ProtectionLevel="0">' + 'x'.repeat(1_600_000) + '</DTS:Executable>'
    const provider: ISsisExecutionProvider = {
      targetId: 'remote:host-wf-2a',
      kind: 'remoteWindows',
      label: 'Remote WinHost',
      shortLabel: 'WinHost',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:host-wf-2a',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        installedProviders: ['OLEDB'],
        supportsWindowsAuth: true,
        supportsMsdtc: true,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['embedded-stream'],
        latencyMs: 5
      }),
      stageSnapshot: async () => {
        stageStarted.resolve()
        return stageGate.promise
      },
      abortStage,
      openWinForms: openWinForms as never,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    const router = new SsisExecutionRouter()
    router.register(provider)

    const client = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: packageId => ({
          packageId,
          packageName: 'Big.dtsx',
          canonicalRoot: '/tmp/ws',
          canonicalPath: '/tmp/ws/Big.dtsx',
          targetServerVersion: 'SQLServer2022'
        }) as never,
        invokeBackend: (async () => ({
          packageName: 'Big.dtsx',
          protectionLevel: '0',
          cleanGitMode: false,
          packageXml: bigXml,
          fileSha256: '0'.repeat(64)
        })) as never,
        updatePackageMetadata: vi.fn() as never
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        createRemoteAppSession: vi.fn() as never,
        awaitRemoteAppSession: vi.fn() as never,
        getProfileView: () => undefined
      }
    })

    const openPromise = client.open({
      packageId: 'pkg-2a',
      targetKind: 'task',
      taskName: 'Data Flow',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf-2a'
    })
    await stageStarted.promise

    await client.cleanupAll()
    stageGate.resolve({ stageId: 'stage-wf-99', generation: 3, bytes: bigXml.length, sha256: 'b'.repeat(64) })

    await expect(openPromise).rejects.toThrow(/canceled/i)
    expect(abortStage).toHaveBeenCalledWith('stage-wf-99', { generation: 3 })
    expect(openWinForms).not.toHaveBeenCalled()
    expect(client.activeSessionCount).toBe(0)
  })

  it('RemoteWinFormsClient.cleanupAll() cancels in-flight open() during trust check and remains reusable afterwards', async () => {
    const trustGate = deferred<boolean>()
    let trustCall = 0
    const openWinForms = vi.fn(async () => ({ changed: false, cancelled: true, dialogResult: 'Cancel' }))

    const { client } = makeWinFormsClientFixture({
      modes: ['embedded-stream'],
      trust: {
        isTrusted: () => {
          trustCall++
          return trustCall === 1 ? trustGate.promise : Promise.resolve(true)
        }
      },
      openWinForms: openWinForms as never
    })

    const open1 = client.open({
      packageId: 'pkg-trust',
      targetKind: 'task',
      taskName: 'Task1',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf'
    })
    await client.cleanupAll()
    trustGate.resolve(true)

    await expect(open1).rejects.toThrow(/canceled/i)
    expect(openWinForms).not.toHaveBeenCalled()

    // Subsequent open after cleanupAll succeeds normally.
    const open2 = await client.open({
      packageId: 'pkg-trust',
      targetKind: 'task',
      taskName: 'Task1',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf'
    })
    expect(open2.supported).toBe(true)
    expect(openWinForms).toHaveBeenCalledTimes(1)
  })

  it('RemoteWinFormsClient.cleanupForPackages() cancels an in-flight open() only for matching packages', async () => {
    const gateA = deferred<boolean>()
    const gateB = deferred<boolean>()
    let callIdx = 0
    const openedTargets: string[] = []
    const openWinForms = vi.fn(async (params: { taskName?: string }) => {
      openedTargets.push(params.taskName ?? '')
      return { changed: false, cancelled: true, dialogResult: 'Cancel' }
    })

    const { client } = makeWinFormsClientFixture({
      modes: ['embedded-stream'],
      trust: {
        isTrusted: () => (++callIdx === 1 ? gateA.promise : gateB.promise)
      },
      openWinForms: openWinForms as never
    })

    const openA = client.open({
      packageId: 'pkg-A',
      targetKind: 'task',
      taskName: 'TaskA',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf'
    })
    const openB = client.open({
      packageId: 'pkg-B',
      targetKind: 'task',
      taskName: 'TaskB',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf'
    })

    expect(await client.cleanupForPackages(['pkg-A'])).toBe(1)
    gateA.resolve(true)
    gateB.resolve(true)

    await expect(openA).rejects.toThrow(/canceled/i)
    const resB = await openB
    expect(resB.supported).toBe(true)
    expect(openedTargets).toEqual(['TaskB'])
  })

  it('RemoteWinFormsClient.cancel(allocatedSessionId) aborts an in-flight Tier 2B open during writeHardenedTempRdpFile before spawnRdpClient', async () => {
    const tempRoot = await makeTempDir('varia-rdp-cancel-alloc-')
    const allocatedId = 'sess_alloc_cancel_0123456789'
    const createGate = deferred<{
      sessionId: string
      expiresAtUtc: string
      rdpHost: string
      rdpPort: number
      remoteAppAlias: string
      pipeName: string
    }>()
    const createStarted = deferred<void>()
    const awaitRemoteAppSession = vi.fn()
    const spawnRdpClient = vi.fn<() => RdpProcessLike>()

    const { client } = makeWinFormsClientFixture({
      modes: ['rdp-remoteapp'],
      tempRootDir: tempRoot,
      createRemoteAppSession: () => {
        createStarted.resolve()
        return createGate.promise
      },
      awaitRemoteAppSession: awaitRemoteAppSession as never,
      spawnRdpClient: spawnRdpClient as never
    })

    // Omit input.sessionId so only server-allocated sessionId identifies the Tier 2B session.
    const openPromise = client.open({
      packageId: 'pkg-rdp-cancel',
      targetKind: 'task',
      taskName: 'Execute SQL',
      mode: 'rdp-remoteapp',
      targetId: 'remote:host-wf'
    })
    await createStarted.promise

    createGate.resolve({
      sessionId: allocatedId,
      expiresAtUtc: new Date(Date.now() + 60_000).toISOString(),
      rdpHost: 'win-rds-01.corp.local',
      rdpPort: 3389,
      remoteAppAlias: 'VariaWinForms',
      pipeName: 'Varia.SsisRemoteHost.RemoteWinForms'
    })
    // Flush microtasks so openTier2BRemoteApp records allocatedId on inFlight.sessionIds and enters writeHardenedTempRdpFile (libuv async I/O).
    await Promise.resolve()
    await Promise.resolve()
    expect(client.activeSessionCount).toBe(0)

    const cancelRes = await client.cancel(allocatedId)
    expect(cancelRes).toEqual({ cancelled: true })

    await expect(openPromise).rejects.toThrow(/canceled/i)
    expect(spawnRdpClient).not.toHaveBeenCalled()
    expect(awaitRemoteAppSession).not.toHaveBeenCalled()
    expect(client.activeSessionCount).toBe(0)
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('RemoteWinFormsClient.cleanupAll() clears activeSessionCount immediately and blocks sendInput/clipboard/resize while Tier 2A RPC is still unwinding', async () => {
    const rpcGate = deferred<{ changed: boolean; cancelled: boolean; dialogResult: string }>()
    const rpcSent = deferred<void>()
    const sendWinFormsInput = vi.fn(async () => ({ accepted: true, active: true }))
    const winFormsClipboard = vi.fn(async () => ({ ok: true, active: true, action: 'get' as const }))
    const resizeWinForms = vi.fn(async () => ({ resized: true, active: true, width: 800, height: 600 }))
    const cancelProvider = vi.fn()

    const provider: ISsisExecutionProvider = {
      targetId: 'remote:host-wf-unwind',
      kind: 'remoteWindows',
      label: 'Remote WinHost',
      shortLabel: 'WinHost',
      supported: true,
      getCapabilities: async () => ({
        targetId: 'remote:host-wf-unwind',
        kind: 'remoteWindows',
        os: 'win32',
        arch: 'x64',
        installedProviders: ['OLEDB'],
        supportsWindowsAuth: true,
        supportsMsdtc: true,
        supportsUnixOdbc: false,
        remoteWinFormsModes: ['embedded-stream'],
        latencyMs: 5
      }),
      openWinForms: async (_params, opts) => {
        opts?.onSent?.(42, 7)
        rpcSent.resolve()
        return rpcGate.promise
      },
      sendWinFormsInput: sendWinFormsInput as never,
      winFormsClipboard: winFormsClipboard as never,
      resizeWinForms: resizeWinForms as never,
      cancel: cancelProvider,
      runExecution: vi.fn() as never,
      resumeExecution: vi.fn() as never,
      stopExecution: vi.fn() as never,
      validatePackage: vi.fn() as never
    }
    const router = new SsisExecutionRouter()
    router.register(provider)

    const client = new RemoteWinFormsClient({
      session: {
        resolvePackageTarget: packageId => ({
          packageId,
          packageName: 'Pkg.dtsx',
          canonicalRoot: '/tmp/ws',
          canonicalPath: '/tmp/ws/Pkg.dtsx',
          targetServerVersion: 'SQLServer2022'
        }) as never,
        invokeBackend: (async () => ({
          packageName: 'Pkg.dtsx',
          protectionLevel: '0',
          cleanGitMode: false,
          packageXml: '<DTS:Executable DTS:ProtectionLevel="0" />',
          fileSha256: '0'.repeat(64)
        })) as never,
        updatePackageMetadata: vi.fn() as never
      },
      trust: { isTrusted: async () => true },
      router,
      registry: {
        createRemoteAppSession: vi.fn() as never,
        awaitRemoteAppSession: vi.fn() as never,
        getProfileView: () => undefined
      }
    })

    const sid = 'sess-unwind-2a'
    const openPromise = client.open({
      sessionId: sid,
      packageId: 'pkg-unwind',
      targetKind: 'task',
      taskName: 'TaskUnwind',
      mode: 'embedded-stream',
      targetId: 'remote:host-wf-unwind'
    })
    await rpcSent.promise
    expect(client.activeSessionCount).toBe(1)

    // cleanupAll() runs while openWinForms RPC is STILL unsettled.
    await client.cleanupAll()
    expect(cancelProvider).toHaveBeenCalledWith(7, 42, 4)
    expect(client.activeSessionCount).toBe(0)

    // Input/clipboard/resize must NOT be forwarded to the provider while the cancelled RPC unwinds.
    expect(await client.sendInput({ sessionId: sid, kind: 'mouseMove', x: 10, y: 20 })).toEqual({ accepted: false, active: false })
    expect(await client.clipboard({ sessionId: sid, action: 'get' })).toEqual({ ok: false, active: false, action: 'get' })
    expect(await client.resize({ sessionId: sid, width: 900, height: 600 })).toEqual({ resized: false, active: false, width: 900, height: 600 })
    expect(sendWinFormsInput).not.toHaveBeenCalled()
    expect(winFormsClipboard).not.toHaveBeenCalled()
    expect(resizeWinForms).not.toHaveBeenCalled()

    // Unwind the old RPC cleanly.
    rpcGate.resolve({ changed: false, cancelled: true, dialogResult: 'Cancel' })
    await expect(openPromise).rejects.toThrow(/canceled/i)
    expect(client.activeSessionCount).toBe(0)
  })
})
