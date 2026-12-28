import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createSecureServer, type Http2SecureServer, type ServerHttp2Session } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FrameKind, FrameParser, encodeFrame } from '../src/shared/ipc/wire/frames'
import { decodeControl, encodeControl } from '../src/shared/ipc/wire/msgpack'
import { PROTOCOL_VERSION, cancelReasons, limits } from '../src/shared/ipc/wire/protocol'
import { ssisHostMethods } from '../src/shared/ssis-host/methods'
import { hybridTargetIdForRemote, type SsisExecutionTargetCapabilities } from '../src/shared/ssis-studio/portability.ts'
import { remoteTargetIdForHost, ssisLocalRemoteHostPolicyUpdateSchema } from '../src/shared/ssis-studio/remote-hosts.ts'
import { SessionStore, sessionWriteSchema } from '../src/main/session-store'
import { testCipher } from '../src/main/secret-cipher'
import { shutdownRemoteSsisResources } from '../src/main/ssis-host/shutdown'
import { scrubScriptLangHostEnv, scriptLangSpawnSpec } from '../src/main/ssis-lang-host/spawn-spec'
import { SsisProjectVault } from '../src/main/ssis-project-vault'
import { scrubSsisRunnerEnv, ssisRunnerSpawnSpec } from '../src/main/ssis-runner/spawn-spec'
import { SsisPathViolationError, SsisWorkspaceRegistry } from '../src/main/ssis-workspace-registry'
import { SsisConnectionsService } from '../src/main/ssis-studio/connections'
import { SsisDeployCoordinator } from '../src/main/ssis-studio/deploy-handlers'
import { SsisExecutionRouter, type ISsisExecutionProvider } from '../src/main/ssis-studio/execution-router'
import { HybridExecutionCoordinator, type HybridLocalProviderLike } from '../src/main/ssis-studio/hybrid-coordinator'
import { SsisPluginsService } from '../src/main/ssis-studio/plugins'
import { SsisRemoteExtensionEditorService } from '../src/main/ssis-studio/remote-extension-editor'
import { LocalWindowsRemoteHostManager, RemoteHostRegistry, connectPinnedHttp2 } from '../src/main/ssis-studio/remote-hosts'
import { registerSsisStudioRemoteHostsIpc } from '../src/main/ssis-studio/remote-hosts-ipc'
import { RemoteWinFormsClient, extractHostIdFromTargetId } from '../src/main/ssis-studio/remote-winforms-client'
import { RemoteWindowsExecutionProvider } from '../src/main/ssis-studio/remote-windows-provider'
import { SsisStudioSessionService, SsisWorkspaceOpenSupersededError } from '../src/main/ssis-studio/session'
import { keptSession, reloadSession, restoreSession } from '../src/renderer/src/services/session'
import { SsisRemoteHostSection } from '../src/renderer/src/settings/SsisRemoteHostSection'

const tempDirs: string[] = []
const servers: Http2SecureServer[] = []
const serverSessions = new Set<ServerHttp2Session>()

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackServer(server: Http2SecureServer): Http2SecureServer {
  servers.push(server)
  server.on('session', sess => {
    serverSessions.add(sess)
    sess.once('close', () => { serverSessions.delete(sess) })
  })
  return server
}

afterEach(async () => {
  for (const sess of [...serverSessions]) {
    try { sess.destroy() } catch { /* ignore */ }
    serverSessions.delete(sess)
  }
  for (const srv of servers.splice(0)) {
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  vi.restoreAllMocks()
})

// Minimal DER X.509 v3 helper supporting BasicConstraints (CA:true / CA:false) for real TLS 1.3 tests.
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
function derOctetStr(bytes: Buffer): Buffer { return derTag(0x04, bytes) }
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const s = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(s, 'ascii'))
}
function toPem(label: string, der: Buffer): string {
  return `-----BEGIN ${label}-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`
}
function basicConstraintsExt(isCa: boolean): Buffer {
  const value = isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq()
  return derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctetStr(value))
}
function mintCaAndLeaves(caCn: string) {
  const caPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const caSpki = caPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))
  const issuer = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(caCn, 'utf8')))))
  const now = new Date(Date.now() - 60_000)
  const exp = new Date(Date.now() + 30 * 86_400_000)
  let serialCounter = 1
  const signCert = (subjectCn: string, spki: Buffer, isCa: boolean) => {
    const serial = Buffer.from([0x01, 0x23, 0x45, serialCounter++])
    const subj = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(subjectCn, 'utf8')))))
    const exts = derTag(0xa3, derSeq(basicConstraintsExt(isCa)))
    const tbs = derSeq(
      derTag(0xa0, derInt(Buffer.from([0x02]))),
      derInt(serial),
      sigAlg,
      issuer,
      derSeq(derUtcTime(now), derUtcTime(exp)),
      subj,
      spki,
      exts
    )
    const sig = cryptoSign('sha256', tbs, caPair.privateKey)
    const der = derSeq(tbs, sigAlg, derBitStr(sig))
    return {
      certPem: toPem('CERTIFICATE', der),
      fingerprintSha256: createHash('sha256').update(der).digest('hex')
    }
  }
  const ca = signCert(caCn, caSpki, true)
  const mintLeaf = (cn: string) => {
    const leaf = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spki = leaf.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const signed = signCert(cn, spki, false)
    return {
      keyPem: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      certPem: signed.certPem,
      fingerprintSha256: signed.fingerprintSha256
    }
  }
  return { caCertPem: ca.certPem, caFingerprintSha256: ca.fingerprintSha256, mintLeaf }
}

function makeCapabilities(
  targetId: string,
  kind: SsisExecutionTargetCapabilities['kind'],
  overrides: Partial<SsisExecutionTargetCapabilities> = {}
): SsisExecutionTargetCapabilities {
  return {
    targetId,
    kind,
    os: 'win32',
    arch: 'x64',
    supportsWindowsAuth: true,
    supportsMsdtc: true,
    ...overrides
  }
}

function makeProvider(targetId: string, overrides: Partial<ISsisExecutionProvider> = {}): ISsisExecutionProvider {
  const kind = overrides.kind ?? (targetId.startsWith('remote:') ? 'remoteWindows' : 'localCrossPlatform')
  return {
    targetId,
    kind,
    label: `Provider ${targetId}`,
    shortLabel: targetId,
    supported: true,
    getCapabilities: vi.fn(async () => makeCapabilities(targetId, kind)),
    stageSnapshot: vi.fn(async (bytes: Uint8Array) => ({
      stageId: `stage-${targetId}`,
      generation: targetId.startsWith('remote:') ? 42 : 7,
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex')
    })),
    abortStage: vi.fn(async (stageId: string) => ({ stageId, aborted: true })),
    runExecution: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 1,
      ssisHostPid: 1,
      errorCount: 0,
      warningCount: 0,
      droppedEvents: 0,
      skippedExecutableIds: [],
      message: 'OK'
    })),
    resumeExecution: vi.fn(async ({ runId }) => ({ runId, resumed: true, found: true })),
    stopExecution: vi.fn(async ({ runId }) => ({ runId, stopped: true, found: true })),
    validatePackage: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      mode: 'project' as const,
      elapsedMs: 1,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      truncated: false,
      message: 'Valid',
      diagnostics: []
    })),
    refreshMetadata: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      elapsedMs: 1,
      message: 'Refreshed',
      columns: [{ name: 'Id', dataType: 'DT_I4' }]
    })),
    inspectExtension: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      targetKind: 'task' as const,
      targetName: 'CustomTask',
      reflectionMode: 'managedDts' as const,
      categories: ['General'],
      properties: []
    })),
    applyExtensionProperties: vi.fn(async () => ({
      ok: true,
      status: 'succeeded' as const,
      changed: false,
      changedCount: 0,
      validationOk: true,
      diagnostics: [],
      message: 'Applied'
    })),
    openWinForms: vi.fn(async (_params, options) => {
      options?.onSent?.(99, 42)
      return { changed: false, cancelled: false, dialogResult: 'OK' }
    }),
    sendWinFormsInput: vi.fn(async () => ({ accepted: true, active: true })),
    winFormsClipboard: vi.fn(async ({ action }) => ({ ok: true, active: true, action, text: 'hello' })),
    resizeWinForms: vi.fn(async ({ width, height }) => ({ resized: true, active: true, width, height })),
    cancel: vi.fn(),
    stop: vi.fn(async () => {}),
    ...overrides
  }
}

describe('Wave 5 — Main Process IPC, Sidecar Security, Hybrid Router, Shutdown & Hot-Exit', () => {
  describe('H-30: HybridExecutionCoordinator chunked staging for validatePackage & refreshMetadata', () => {
    it('re-stages cached payload onto remoteProvider with remote stageId/generation and aborts both remote & local stages in finally', async () => {
      const localProvider: HybridLocalProviderLike = {
        ...makeProvider('local:cross-platform', { kind: 'localCrossPlatform' }),
        completeHybridLeaf: vi.fn(async ({ runId, proxyCallId }) => ({ runId, proxyCallId, completed: true, found: true }))
      }
      const remoteProvider = makeProvider('remote:win-host-1', { kind: 'remoteWindows' })
      const hybrid = new HybridExecutionCoordinator(localProvider, remoteProvider)

      // 1. validatePackage with chunked project staging
      const projectBytes = Buffer.from('PK\x03\x04project-ispac-bytes')
      const localStaged = await hybrid.stageSnapshot(projectBytes, { kind: 'project', targetBand: '16.0' })
      expect(localStaged.stageId).toBe('stage-local:cross-platform')
      expect(localStaged.generation).toBe(7)

      const valRes = await hybrid.validatePackage(
        { trusted: true, kind: 'project', stageId: localStaged.stageId, targetBand: '16.0', packageEntryName: 'Main.dtsx' },
        { generation: localStaged.generation, targetBand: '16.0' }
      )
      expect(valRes.ok).toBe(true)
      expect(remoteProvider.stageSnapshot).toHaveBeenCalledWith(expect.any(Buffer), { kind: 'project', targetBand: '16.0' })
      expect(remoteProvider.validatePackage).toHaveBeenCalledWith(
        expect.objectContaining({ stageId: 'stage-remote:win-host-1', kind: 'project' }),
        expect.objectContaining({ generation: 42, targetBand: '16.0' })
      )
      expect(remoteProvider.abortStage).toHaveBeenCalledWith('stage-remote:win-host-1', { generation: 42 })
      expect(localProvider.abortStage).toHaveBeenCalledWith('stage-local:cross-platform', { generation: 7 })

      // 2. refreshMetadata (>2 MiB staged package) cleans up BOTH remote & local stages even on failure
      vi.mocked(remoteProvider.refreshMetadata!).mockRejectedValueOnce(new Error('remote refresh boom'))
      const bigPkg = Buffer.from('<DTS:Executable />')
      const localStaged2 = await hybrid.stageSnapshot(bigPkg, { kind: 'package', targetBand: '17.0' })
      await expect(hybrid.refreshMetadata(
        { trusted: true, taskId: 'dft-1', stageId: localStaged2.stageId, targetBand: '17.0' },
        { generation: localStaged2.generation, targetBand: '17.0' }
      )).rejects.toThrow('remote refresh boom')

      expect(remoteProvider.refreshMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ stageId: 'stage-remote:win-host-1', taskId: 'dft-1' }),
        expect.objectContaining({ generation: 42, targetBand: '17.0' })
      )
      expect(remoteProvider.abortStage).toHaveBeenCalledTimes(2)
      expect(localProvider.abortStage).toHaveBeenCalledTimes(2)
    })
  })

  describe('H-31: RemoteWindowsExecutionProvider.testConnection strips client-local workspaceRoot', () => {
    it('omits workspaceRoot on the wire when sending ssisHost.connection.test to Varia.SsisRemoteHost', async () => {
      const pki = mintCaAndLeaves('Varia Test Host CA')
      const serverLeaf = pki.mintLeaf('Varia Remote Server')
      const clientLeaf = pki.mintLeaf('Varia Client')
      const receivedTestParams: Record<string, unknown>[] = []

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
                  pid: 5555,
                  runtime: '.NET Framework 4.8',
                  platform: 'Windows 11',
                  arch: 'x64',
                  maxFrameBytes: limits.requestBody,
                  methods: ssisHostMethods.filter(m => !m.startsWith('ssisHost.dpapi.'))
                })))
              } else if (frame.kind === FrameKind.REQUEST) {
                const req = decodeControl(frame.body) as { method: string; params: Record<string, unknown> }
                if (req.method === 'ssisHost.connection.test') {
                  receivedTestParams.push(req.params)
                  stream.write(encodeFrame(FrameKind.RESPONSE, frame.id, 0, encodeControl({
                    result: { ok: true, status: 'succeeded', elapsedMs: 5, message: 'Connected' }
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

      const fakeRegistry = {
        getProfileView: () => ({
          id: 'host-h31',
          targetId: 'remote:host-h31',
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
        openRpcStream: async () => {
          const session = await connectPinnedHttp2({
            host: '127.0.0.1',
            port,
            serverFingerprintSha256: serverLeaf.fingerprintSha256,
            clientCertPem: clientLeaf.certPem,
            clientKeyPem: clientLeaf.keyPem,
            caCertPem: pki.caCertPem
          })
          const stream = session.request({ ':method': 'POST', ':path': '/v2/session', 'content-type': 'application/x-varia-protocol-v2' })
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

      const provider = new RemoteWindowsExecutionProvider('host-h31', fakeRegistry)
      const res = await provider.testConnection({
        creationName: 'OLEDB',
        connectionString: 'Provider=MSOLEDBSQL;Server=sql01;Database=Sales;',
        timeoutSeconds: 15,
        targetBand: '16.0',
        workspaceRoot: '/Users/dev/client-local-secret-workspace'
      })
      await provider.stop()

      expect(res.ok).toBe(true)
      expect(receivedTestParams).toHaveLength(1)
      expect(receivedTestParams[0]).not.toHaveProperty('workspaceRoot')
      expect(receivedTestParams[0]?.creationName).toBe('OLEDB')
    })
  })

  describe('H-32: Strict platform-specific env allowlists for Runner & ScriptLangHost', () => {
    it('strips cloud/API/SQL secrets and runtime hooks and never returns undefined env', () => {
      const poisonedEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/home/dev',
        SYSTEMROOT: 'C:\\Windows',
        DOTNET_ROOT: '/usr/share/dotnet',
        ODBCINI: '/etc/odbc.ini',
        KRB5CCNAME: 'FILE:/tmp/krb5cc_1000',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        GITHUB_TOKEN: 'ghp_secret',
        OPENAI_API_KEY: 'sk-secret',
        DATABASE_URL: 'postgres://user:pw@host/db',
        AZURE_CLIENT_SECRET: 'az-secret',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/gcp.json',
        VARIA_TEST_SQL_PASSWORD: 'sql-secret',
        DOTNET_STARTUP_HOOKS: '/tmp/hook.dll',
        COMPLUS_STARTUPHOOKS: '/tmp/hook2.dll',
        CORECLR_ENABLE_PROFILING: '1',
        LD_PRELOAD: '/tmp/evil.so',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        NODE_OPTIONS: '--require /tmp/evil.js',
        RANDOM_LEAKED_SECRET: 'nope'
      }

      const linuxRunner = scrubSsisRunnerEnv(poisonedEnv, 'linux')
      expect(linuxRunner.PATH).toBe(poisonedEnv.PATH)
      expect(linuxRunner.HOME).toBe('/home/dev')
      expect(linuxRunner.DOTNET_ROOT).toBe('/usr/share/dotnet')
      expect(linuxRunner.ODBCINI).toBe('/etc/odbc.ini')
      expect(linuxRunner.KRB5CCNAME).toBe('FILE:/tmp/krb5cc_1000')
      expect(linuxRunner.SYSTEMROOT).toBeUndefined()
      for (const secret of [
        'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'DATABASE_URL',
        'AZURE_CLIENT_SECRET', 'GOOGLE_APPLICATION_CREDENTIALS', 'VARIA_TEST_SQL_PASSWORD',
        'DOTNET_STARTUP_HOOKS', 'COMPLUS_STARTUPHOOKS', 'CORECLR_ENABLE_PROFILING',
        'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'RANDOM_LEAKED_SECRET'
      ]) {
        expect(linuxRunner[secret], `runner linux ${secret}`).toBeUndefined()
      }

      const winRunner = scrubSsisRunnerEnv(poisonedEnv, 'win32')
      expect(winRunner.SYSTEMROOT).toBe('C:\\Windows')
      expect(winRunner.KRB5CCNAME).toBeUndefined()
      expect(winRunner.GITHUB_TOKEN).toBeUndefined()

      // Even when options.env is omitted, spawn-spec returns a defined scrubbed object (never undefined).
      const runnerDefault = ssisRunnerSpawnSpec({
        packaged: true, root: '/app', resourcesPath: '/res', platform: 'linux', smokeTest: false
      })
      expect(runnerDefault.env).toBeDefined()
      expect(runnerDefault.env?.LD_PRELOAD).toBeUndefined()

      const langLinux = scrubScriptLangHostEnv(poisonedEnv, 'linux')
      expect(langLinux.PATH).toBe(poisonedEnv.PATH)
      expect(langLinux.DOTNET_ROOT).toBe('/usr/share/dotnet')
      expect(langLinux.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      expect(langLinux.GITHUB_TOKEN).toBeUndefined()
      expect(langLinux.OPENAI_API_KEY).toBeUndefined()
      expect(langLinux.DOTNET_STARTUP_HOOKS).toBeUndefined()
      expect(langLinux.LD_PRELOAD).toBeUndefined()

      const langSpec = scriptLangSpawnSpec({
        packaged: false, root: '/repo', resourcesPath: '/res', platform: 'win32', smokeTest: false, env: poisonedEnv
      })
      expect(langSpec.env?.SYSTEMROOT).toBe('C:\\Windows')
      expect(langSpec.env?.VARIA_SSIS_SDK_DIR).toContain('ssis-sdk')
      expect(langSpec.env?.OPENAI_API_KEY).toBeUndefined()
      expect(langSpec.env?.DOTNET_STARTUP_HOOKS).toBeUndefined()
    })
  })

  describe('H-33: LocalWindowsRemoteHostManager OS picker, symlink/UNC guards & scrubbed CLI env', () => {
    it('blocks raw executablePath over IPC, enforces pre/post-realpath guards, scrubs CLI env, and renders read-only picker UI', async () => {
      // Schema rejects raw executablePath over IPC
      expect(ssisLocalRemoteHostPolicyUpdateSchema.safeParse({
        executablePath: 'C:\\Program Files\\Varia\\Varia.SsisRemoteHost.exe'
      }).success).toBe(false)

      const dir = await makeTempDir('varia-h33-')
      const statePath = join(dir, 'state.json')
      const fakeExe = join(dir, 'Varia.SsisRemoteHost.exe')
      await writeFile(fakeExe, 'MZ', 'utf8')

      let capturedEnv: NodeJS.ProcessEnv | undefined
      const mgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: dir,
        stateFilePath: statePath,
        defaultExecutablePaths: [fakeExe],
        probeRunning: async () => false,
        env: {
          PATH: 'C:\\Windows\\System32',
          SYSTEMROOT: 'C:\\Windows',
          AWS_SECRET_ACCESS_KEY: 'must-not-leak',
          GITHUB_TOKEN: 'must-not-leak-gh',
          DOTNET_STARTUP_HOOKS: 'C:\\evil\\hook.dll'
        },
        execFile: async (_file, _args, options) => {
          capturedEnv = options?.env
          return { stdout: JSON.stringify({ serverFingerprintSha256: 'a'.repeat(64), pairingArmed: false }), stderr: '' }
        }
      })

      // Direct JS bypass of executablePath into updatePolicy throws SsisPathViolationError
      await expect(mgr.updatePolicy({ executablePath: 'C:\\Varia\\Varia.SsisRemoteHost.exe' } as never))
        .rejects.toThrow(SsisPathViolationError)

      // runCli passes scrubbed allowlisted env
      const status = await mgr.getStatus()
      expect(status.installed).toBe(true)
      expect(capturedEnv?.SYSTEMROOT).toBe('C:\\Windows')
      expect(capturedEnv?.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      expect(capturedEnv?.GITHUB_TOKEN).toBeUndefined()
      expect(capturedEnv?.DOTNET_STARTUP_HOOKS).toBeUndefined()

      // Symlink-to-UNC rejected BEFORE realpath
      const realpathSpy = vi.fn(async (p: string) => p)
      const guardedMgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: dir,
        stateFilePath: join(dir, 'state-guarded.json'),
        defaultExecutablePaths: [],
        pathGuardDeps: {
          platform: 'win32',
          lstat: async p => ({
            isSymbolicLink: () => p.toLowerCase().endsWith('\\linkdir'),
            isDirectory: () => !p.toLowerCase().endsWith('.exe')
          }),
          readlink: async () => '\\\\attacker\\share\\evil',
          realpath: realpathSpy
        }
      })
      await expect(guardedMgr.configureExecutableFromDialogPath('C:\\LinkDir\\Varia.SsisRemoteHost.exe'))
        .rejects.toThrow(SsisPathViolationError)
      expect(realpathSpy).not.toHaveBeenCalled()

      // Direct symlink executable rejected
      const symlinkExeMgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: dir,
        stateFilePath: join(dir, 'state-symlink.json'),
        defaultExecutablePaths: [],
        pathGuardDeps: {
          platform: 'win32',
          lstat: async p => ({
            isSymbolicLink: () => p.toLowerCase().endsWith('varia.ssisremotehost.exe'),
            isDirectory: () => false
          }),
          readlink: async () => 'C:\\Safe\\Varia.SsisRemoteHost.exe',
          realpath: async () => 'C:\\Safe\\Varia.SsisRemoteHost.exe'
        }
      })
      await expect(symlinkExeMgr.configureExecutableFromDialogPath('C:\\Tools\\Varia.SsisRemoteHost.exe'))
        .rejects.toThrow(SsisPathViolationError)

      // Post-realpath UNC rejected
      const postUncMgr = new LocalWindowsRemoteHostManager({
        platform: 'win32',
        dataDir: dir,
        stateFilePath: join(dir, 'state-postunc.json'),
        defaultExecutablePaths: [],
        pathGuardDeps: {
          platform: 'win32',
          lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
          readlink: async () => { throw new Error('not link') },
          realpath: async () => '\\\\attacker\\share\\Varia.SsisRemoteHost.exe'
        }
      })
      await expect(postUncMgr.configureExecutableFromDialogPath('C:\\Tools\\Varia.SsisRemoteHost.exe'))
        .rejects.toThrow(SsisPathViolationError)

      // IPC handler registers varia:ssis-studio-local-remote-host-pick-executable with trusted() check
      const handlers = new Map<string, (ev: unknown, arg: unknown) => Promise<{ ok: boolean; error?: string }>>()
      registerSsisStudioRemoteHostsIpc({
        ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never) } },
        trusted: ev => (ev as unknown) === 'TRUSTED',
        registry: new RemoteHostRegistry({ filePath: join(dir, 'hosts.json'), cipher: testCipher() }),
        router: new SsisExecutionRouter(),
        localHostManager: mgr
      })
      expect(handlers.has('varia:ssis-studio-local-remote-host-pick-executable')).toBe(true)
      expect(await handlers.get('varia:ssis-studio-local-remote-host-pick-executable')!('UNTRUSTED', undefined))
        .toEqual({ ok: false, error: 'Untrusted IPC sender.' })

      // UI component renders without error and source omits raw executablePath from policy update
      const html = renderToStaticMarkup(createElement(SsisRemoteHostSection, { platform: 'win32' }))
      expect(html).toContain('Checking local Varia.SsisRemoteHost status')
      const sectionSrc = readFileSync('src/renderer/src/settings/SsisRemoteHostSection.tsx', 'utf8')
      expect(sectionSrc).toContain('pickLocalRemoteHostExecutable')
      expect(sectionSrc).toContain('readOnly')
      expect(sectionSrc).not.toContain('executablePath: executablePath.trim()')
    })
  })

  describe('H-34: Pre-realpath symlink/UNC/ADS guards in registerPickedIspacFile & installArchivePath', () => {
    it('blocks UNC, ADS, traversal, symlink-to-UNC pre-realpath, and post-realpath UNC in both paths', async () => {
      const realpathSpy = vi.fn(async (p: string) => p)
      const coord = new SsisDeployCoordinator({
        session: {} as never,
        pathGuardDeps: {
          platform: 'win32',
          lstat: async p => ({
            isSymbolicLink: () => p.toLowerCase().includes('smblink'),
            isDirectory: () => !p.toLowerCase().endsWith('.ispac')
          }),
          readlink: async () => '\\\\attacker\\share\\evil.ispac',
          realpath: realpathSpy
        }
      })

      await expect(coord.registerPickedIspacFile('\\\\attacker\\share\\a.ispac')).rejects.toThrow(SsisPathViolationError)
      await expect(coord.registerPickedIspacFile('\\\\?\\C:\\a.ispac')).rejects.toThrow(SsisPathViolationError)
      await expect(coord.registerPickedIspacFile('C:\\dir\\a.ispac:ads')).rejects.toThrow(SsisPathViolationError)
      await expect(coord.registerPickedIspacFile('C:\\dir\\..\\a.ispac')).rejects.toThrow(SsisPathViolationError)
      await expect(coord.registerPickedIspacFile('C:\\SmbLink\\a.ispac')).rejects.toThrow(SsisPathViolationError)
      expect(realpathSpy).not.toHaveBeenCalled()

      // Post-realpath UNC rejected
      const postUncCoord = new SsisDeployCoordinator({
        session: {} as never,
        pathGuardDeps: {
          platform: 'win32',
          lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
          realpath: async () => '\\\\attacker\\share\\a.ispac'
        }
      })
      await expect(postUncCoord.registerPickedIspacFile('C:\\Safe\\a.ispac')).rejects.toThrow(SsisPathViolationError)

      // SsisPluginsService.installArchivePath enforces the same pre/post-realpath guards
      const pluginRealpathSpy = vi.fn(async (p: string) => p)
      const invokeBackend = vi.fn(async () => ({ plugin: { id: 'p', version: '1.0.0' } }))
      const plugins = new SsisPluginsService({
        session: { invokeBackend: invokeBackend as never, getActiveWorkspaceRoot: () => 'C:\\Work' },
        trust: { isTrusted: async () => true },
        pathGuardDeps: {
          platform: 'win32',
          lstat: async p => ({
            isSymbolicLink: () => p.toLowerCase().includes('smblink'),
            isDirectory: () => !p.toLowerCase().endsWith('.zip')
          }),
          readlink: async () => '\\\\attacker\\share\\bundle.zip',
          realpath: pluginRealpathSpy
        }
      })

      await expect(plugins.installArchivePath('\\\\attacker\\share\\bundle.zip')).rejects.toThrow(SsisPathViolationError)
      await expect(plugins.installArchivePath('C:\\dir\\bundle.zip:ads')).rejects.toThrow(SsisPathViolationError)
      await expect(plugins.installArchivePath('C:\\dir\\..\\bundle.zip')).rejects.toThrow(SsisPathViolationError)
      await expect(plugins.installArchivePath('C:\\SmbLink\\bundle.zip')).rejects.toThrow(SsisPathViolationError)
      expect(pluginRealpathSpy).not.toHaveBeenCalled()
      expect(invokeBackend).not.toHaveBeenCalled()

      // Post-realpath UNC in plugins rejected
      const postUncPlugins = new SsisPluginsService({
        session: { invokeBackend: invokeBackend as never, getActiveWorkspaceRoot: () => 'C:\\Work' },
        trust: { isTrusted: async () => true },
        pathGuardDeps: {
          platform: 'win32',
          lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
          realpath: async () => '\\\\attacker\\share\\bundle.zip'
        }
      })
      await expect(postUncPlugins.installArchivePath('C:\\Safe\\bundle.zip')).rejects.toThrow(SsisPathViolationError)
      expect(invokeBackend).not.toHaveBeenCalled()
    })
  })

  describe('M-32: Serialized SsisStudioSessionService.openRegisteredHandle with monotonic openEpoch', () => {
    it('cancels superseded slower open, closes leaked backend session, scrubs secrets, and never overwrites newer workspace', async () => {
      const dir = await makeTempDir('varia-m32-')
      const projA = join(dir, 'SlowA.dtproj')
      const projB = join(dir, 'FastB.dtproj')
      await writeFile(projA, '<Project />', 'utf8')
      await writeFile(projB, '<Project />', 'utf8')

      let resolveA!: (value: unknown) => void
      let markASent!: () => void
      let aSent = new Promise<void>(resolve => { markASent = resolve })
      const closedSessions: string[] = []
      const cancelCalls: Array<{ generation: number; id: number }> = []
      let reqIdSeq = 1

      const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher())
      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>, options?: { onSent?: (id: number, gen: number) => void }) => {
            const id = reqIdSeq++
            options?.onSent?.(id, 1)
            if (method === 'ssisStudio.openProject') {
              const p = String(params.projectPath ?? '')
              if (p.endsWith('SlowA.dtproj')) {
                markASent()
                return new Promise(resolve => { resolveA = resolve })
              }
              return {
                solutionSessionId: 'sol-B',
                name: 'FastB',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'DontSaveSensitive',
                requiresPassword: false,
                locked: false,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.closeSolution') {
              closedSessions.push(String(params.solutionSessionId))
              return { closed: true }
            }
            return {}
          }) as never,
          cancel: (generation, id) => { cancelCalls.push({ generation, id }) }
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'x', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false
      })

      // Fire slow open A, wait deterministically until its backend request is in flight, then fire fast open B
      const openAPromise = session.openFromDialogPath(projA)
      await aSent
      const openBPromise = session.openFromDialogPath(projB)

      // Open B should immediately cancel A's in-flight backend request
      expect(cancelCalls.length).toBeGreaterThanOrEqual(1)

      // Now let A's backend call resolve late
      resolveA({
        solutionSessionId: 'sol-A',
        name: 'SlowA',
        deploymentModel: 'Project',
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'DontSaveSensitive',
        requiresPassword: false,
        locked: false,
        hasProjectParams: false,
        projectParamCount: 0,
        sensitiveParamCount: 0,
        packages: [],
        connectionManagers: [],
        externalScripts: [],
        variaLayouts: []
      })

      await expect(openAPromise).rejects.toThrow(SsisWorkspaceOpenSupersededError)
      const wsB = await openBPromise
      expect(wsB.name).toBe('FastB')
      expect((await session.getWorkspace()).name).toBe('FastB')
      // Leaked backend session sol-A MUST be closed
      expect(closedSessions).toContain('sol-A')

      // Closing solution while another open is in-flight prevents that open from committing
      aSent = new Promise<void>(resolve => { markASent = resolve })
      const openA2Promise = session.openFromDialogPath(projA)
      await aSent
      const closePromise = session.closeSolution()
      resolveA({
        solutionSessionId: 'sol-A2',
        name: 'SlowA',
        deploymentModel: 'Project',
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'DontSaveSensitive',
        requiresPassword: false,
        locked: false,
        hasProjectParams: false,
        projectParamCount: 0,
        sensitiveParamCount: 0,
        packages: [],
        connectionManagers: [],
        externalScripts: [],
        variaLayouts: []
      })
      await expect(openA2Promise).rejects.toThrow(SsisWorkspaceOpenSupersededError)
      const closedSnap = await closePromise
      expect(closedSnap.kind).toBe('none')
      expect(closedSessions).toContain('sol-A2')
      expect(closedSessions).toContain('sol-B')
    })

    it('commits workspace B atomically before awaiting onWorkspaceClosed so a concurrent failing open C never leaves half-wiped A active', async () => {
      const dir = await makeTempDir('varia-m32-commit-')
      const projA = join(dir, 'ProjA.dtproj')
      const projB = join(dir, 'ProjB.dtproj')
      const projC = join(dir, 'ProjC.dtproj')
      await writeFile(projA, '<Project />', 'utf8')
      await writeFile(projB, '<Project />', 'utf8')
      await writeFile(projC, '<Project />', 'utf8')

      let releaseCloseHook!: () => void
      let markCloseHookEntered!: () => void
      const closeHookEntered = new Promise<void>(resolve => { markCloseHookEntered = resolve })
      const closedSessions: string[] = []
      const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher())
      const registry = new SsisWorkspaceRegistry()

      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'ssisStudio.openProject') {
              const p = String(params.projectPath ?? '')
              if (p.endsWith('ProjC.dtproj')) {
                throw new Error('Corrupt project C')
              }
              const name = p.endsWith('ProjA.dtproj') ? 'ProjA' : 'ProjB'
              return {
                solutionSessionId: `sol-${name}`,
                name,
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: true,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.unlockProject') {
              const name = String(params.projectPath ?? '').endsWith('ProjA.dtproj') ? 'ProjA' : 'ProjB'
              return {
                name,
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.closeSolution') {
              closedSessions.push(String(params.solutionSessionId))
              return { closed: true }
            }
            return {}
          }) as never
        },
        registry,
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'x', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false,
        onWorkspaceClosed: async () => {
          markCloseHookEntered()
          await new Promise<void>(resolve => { releaseCloseHook = resolve })
        }
      })

      // Open and unlock A
      const wsA = await session.openFromDialogPath(projA)
      const projAId = wsA.projects[0]!.id
      await session.unlockProject({ projectId: projAId, password: 'PwA', rememberInVault: false, tryOtherLocked: false })
      expect(session.getUnlockedProjectPassword(projAId)).toBe('PwA')

      // Start opening B; pause inside onWorkspaceClosed while B commits
      const openBPromise = session.openFromDialogPath(projB)
      await closeHookEntered

      // Trigger a newer open C that will fail while onWorkspaceClosed is still awaiting
      const openCPromise = session.openFromDialogPath(projC)
      releaseCloseHook()

      const wsB = await openBPromise
      expect(wsB.name).toBe('ProjB')
      await expect(openCPromise).rejects.toThrow('Corrupt project C')

      // Active workspace MUST be intact ProjB (never half-wiped ProjA), A's session closed, B's session NOT closed
      const activeSnap = await session.getWorkspace()
      expect(activeSnap.name).toBe('ProjB')
      expect(session.getUnlockedProjectPassword(projAId)).toBeUndefined()
      expect(closedSessions).toContain('sol-ProjA')
      expect(closedSessions).not.toContain('sol-ProjB')
    })

    it('never lets openPreparedRestoreHandle supersede an in-flight user open, and yields if user opens while restore is in-flight', async () => {
      const dir = await makeTempDir('varia-m32-restore-')
      const restoredProj = join(dir, 'Restored.dtproj')
      const userProj = join(dir, 'UserPicked.dtproj')
      await writeFile(restoredProj, '<Project />', 'utf8')
      await writeFile(userProj, '<Project />', 'utf8')

      let releaseOpen!: (name: string) => void
      let markSent!: () => void
      let sent = new Promise<void>(resolve => { markSent = resolve })
      const cancelCalls: Array<{ generation: number; id: number }> = []
      const closedSessions: string[] = []
      let reqId = 1

      const registry = new SsisWorkspaceRegistry()
      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>, options?: { onSent?: (id: number, gen: number) => void }) => {
            options?.onSent?.(reqId++, 1)
            if (method === 'ssisStudio.openProject') {
              const p = String(params.projectPath ?? '')
              const name = p.endsWith('UserPicked.dtproj') ? 'UserPicked' : 'Restored'
              markSent()
              return new Promise(resolve => {
                releaseOpen = () => resolve({
                  solutionSessionId: `sol-${name}`,
                  name,
                  deploymentModel: 'Project',
                  targetServerVersion: 'SQLServer2022',
                  protectionLevel: 'DontSaveSensitive',
                  requiresPassword: false,
                  locked: false,
                  hasProjectParams: false,
                  projectParamCount: 0,
                  sensitiveParamCount: 0,
                  packages: [],
                  connectionManagers: [],
                  externalScripts: [],
                  variaLayouts: []
                })
              })
            }
            if (method === 'ssisStudio.closeSolution') {
              closedSessions.push(String(params.solutionSessionId))
              return { closed: true }
            }
            return {}
          }) as never,
          cancel: (generation, id) => { cancelCalls.push({ generation, id }) }
        },
        registry,
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault: new SsisProjectVault(join(dir, 'vault.json'), testCipher()),
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'x', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false
      })

      // Case 1: User starts opening UserPicked while active is still 'none'; restore arrives concurrently
      const restoreHandle = await session.prepareSessionRestoreHandle('project', restoredProj)
      const userOpenPromise = session.openFromDialogPath(userProj)
      await sent

      const restorePromise = session.openPreparedRestoreHandle(restoreHandle)
      // Restore MUST NOT cancel or supersede the user's open
      expect(cancelCalls).toHaveLength(0)

      releaseOpen('UserPicked')
      const userSnap = await userOpenPromise
      const restoreSnap = await restorePromise
      expect(userSnap.name).toBe('UserPicked')
      expect(restoreSnap).toBeNull()
      expect(registry.get(restoreHandle.id)).toBeUndefined()
      expect((await session.getWorkspace()).name).toBe('UserPicked')

      // Case 2: Fresh session where restore starts FIRST, then user clicks Open while restore is awaiting backend
      await session.closeSolution()
      sent = new Promise<void>(resolve => { markSent = resolve })
      const restoreHandle2 = await session.prepareSessionRestoreHandle('project', restoredProj)
      const restorePromise2 = session.openPreparedRestoreHandle(restoreHandle2)
      await sent
      const releaseRestore = releaseOpen
      sent = new Promise<void>(resolve => { markSent = resolve })
      const userOpenPromise2 = session.openFromDialogPath(userProj)
      releaseRestore('Restored')
      await sent
      releaseOpen('UserPicked')

      expect(await restorePromise2).toBeNull()
      expect((await userOpenPromise2).name).toBe('UserPicked')
      expect(closedSessions).toContain('sol-Restored')
    })

    it('serializes createProject (addToSolution & newSolution) against concurrent closeSolution / openFromDialogPath', async () => {
      const dir = await makeTempDir('varia-m32-create-')
      const slnPath = join(dir, 'Base.sln')
      const otherProj = join(dir, 'Other.dtproj')
      await writeFile(slnPath, 'Microsoft Visual Studio Solution File', 'utf8')
      await writeFile(otherProj, '<Project />', 'utf8')

      let releaseCreate!: () => void
      let markCreateSent!: () => void
      let createSent = new Promise<void>(resolve => { markCreateSent = resolve })
      const closedSessions: string[] = []
      const unlockCalls: Array<Record<string, unknown>> = []

      const registry = new SsisWorkspaceRegistry()
      const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher())
      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'ssisStudio.openSolution') {
              return { solutionSessionId: 'sol-base', name: 'Base', format: 'sln', projects: [] }
            }
            if (method === 'ssisStudio.openProject') {
              return {
                solutionSessionId: 'sol-other',
                name: 'Other',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'DontSaveSensitive',
                requiresPassword: false,
                locked: false,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.createProject') {
              const projName = String(params.projectName ?? 'Added')
              const projFile = join(dir, projName, `${projName}.dtproj`)
              markCreateSent()
              return new Promise(resolve => {
                releaseCreate = () => resolve({
                  solutionSessionId: params.solutionSessionId ?? 'sol-transient-new',
                  solutionPath: params.solutionPath ? undefined : join(dir, `${projName}.sln`),
                  projectPath: projFile,
                  projectGuid: '{11111111-1111-1111-1111-111111111111}',
                  project: {
                    name: projName,
                    deploymentModel: 'Project',
                    targetServerVersion: 'SQLServer2022',
                    protectionLevel: 'EncryptSensitiveWithPassword',
                    requiresPassword: true,
                    locked: false,
                    hasProjectParams: false,
                    projectParamCount: 0,
                    sensitiveParamCount: 0,
                    packages: [],
                    connectionManagers: [],
                    externalScripts: [],
                    variaLayouts: []
                  }
                })
              })
            }
            if (method === 'ssisStudio.unlockProject') {
              unlockCalls.push(params)
              return {}
            }
            if (method === 'ssisStudio.closeSolution') {
              closedSessions.push(String(params.solutionSessionId))
              return { closed: true }
            }
            return {}
          }) as never
        },
        registry,
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'sln', name: 'Base', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false
      })

      // 1. addToSolution interrupted by closeSolution never mutates closed workspace or leaks password
      await session.openFromDialogPath(slnPath)
      const addPromise = session.createProject({
        mode: 'addToSolution',
        projectName: 'AddedProj',
        deploymentModel: 'Project',
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'EncryptSensitiveWithPassword',
        password: 'Secret1!',
        rememberPassword: false,
        cleanGitMode: true
      })
      await createSent
      const closePromise = session.closeSolution()
      releaseCreate()

      await expect(addPromise).rejects.toThrow(SsisWorkspaceOpenSupersededError)
      const closedSnap = await closePromise
      expect(closedSnap.kind).toBe('none')
      expect(closedSnap.projects).toHaveLength(0)
      expect([...vault.sessionPasswordEntries()]).toHaveLength(0)

      // 2. newSolution interrupted by openFromDialogPath closes transient session and never unlocks/overwrites newer workspace
      createSent = new Promise<void>(resolve => { markCreateSent = resolve })
      const picked = await session.registerPickedFolder(dir)
      const newSlnPromise = session.createProject({
        mode: 'newSolution',
        locationId: picked.locationId,
        solutionName: 'CreatedSln',
        projectName: 'CreatedProj',
        deploymentModel: 'Project',
        targetServerVersion: 'SQLServer2022',
        protectionLevel: 'EncryptSensitiveWithPassword',
        password: 'Secret2!',
        rememberPassword: false,
        cleanGitMode: true
      })
      await createSent
      const openOtherPromise = session.openFromDialogPath(otherProj)
      releaseCreate()

      await expect(newSlnPromise).rejects.toThrow(SsisWorkspaceOpenSupersededError)
      const otherSnap = await openOtherPromise
      expect(otherSnap.name).toBe('Other')
      expect(closedSessions).toContain('sol-transient-new')
      expect(unlockCalls).toHaveLength(0)
    })
  })

  describe('M-33: Ordered 3-phase remote shutdown within budget', () => {
    it('executes Phase 1 (disposeRemote + cleanupAll) -> Phase 2 (remoteProvider.stop) -> Phase 3 (tunnels.closeAll) strictly in order', async () => {
      const order: string[] = []
      await shutdownRemoteSsisResources({
        hybridProviders: [{
          disposeRemote: async () => {
            order.push('p1:disposeRemote:start')
            await new Promise(r => setTimeout(r, 20))
            order.push('p1:disposeRemote:end')
          }
        }],
        remoteWinForms: {
          cleanupAll: async () => {
            order.push('p1:winforms:start')
            await new Promise(r => setTimeout(r, 15))
            order.push('p1:winforms:end')
          }
        },
        remoteProviders: [{
          stop: async () => {
            order.push('p2:remoteStop:start')
            await new Promise(r => setTimeout(r, 15))
            order.push('p2:remoteStop:end')
          }
        }],
        tunnels: {
          closeAll: async () => {
            order.push('p3:tunnelsClose:start')
            order.push('p3:tunnelsClose:end')
          }
        }
      })

      expect(order.indexOf('p1:disposeRemote:end')).toBeLessThan(order.indexOf('p2:remoteStop:start'))
      expect(order.indexOf('p1:winforms:end')).toBeLessThan(order.indexOf('p2:remoteStop:start'))
      expect(order.indexOf('p2:remoteStop:end')).toBeLessThan(order.indexOf('p3:tunnelsClose:start'))
    })

    it('advances to Phase 2 and Phase 3 within budget even if Phase 1 hangs', async () => {
      const events: string[] = []
      await shutdownRemoteSsisResources({
        hybridProviders: [{ disposeRemote: () => new Promise<void>(() => {}) }],
        remoteProviders: [{ stop: async () => { events.push('p2:stop') } }],
        tunnels: { closeAll: async () => { events.push('p3:tunnels') } },
        phaseTimeoutsMs: { phase1: 25, phase2: 50, phase3: 50 }
      })
      expect(events).toEqual(['p2:stop', 'p3:tunnels'])

      const mainSrc = readFileSync('src/main/index.ts', 'utf8')
      expect(mainSrc).toContain('shutdownRemoteSsisResources')
    })
  })

  describe('M-34: HybridExecutionCoordinator delegates Extension Editor & Remote WinForms and accepts hybrid:remote:<hostId>', () => {
    it('delegates inspectExtension, applyExtensionProperties, openWinForms, input, clipboard, resize, and cancel to remoteProvider', async () => {
      expect(extractHostIdFromTargetId('remote:host-1')).toBe('host-1')
      expect(extractHostIdFromTargetId('hybrid:remote:host-1')).toBe('host-1')
      expect(extractHostIdFromTargetId('local:windows')).toBeNull()
      expect(extractHostIdFromTargetId('hybrid:remote:')).toBeNull()

      const localProvider: HybridLocalProviderLike = {
        ...makeProvider('local:cross-platform', { kind: 'localCrossPlatform' }),
        completeHybridLeaf: vi.fn(async ({ runId, proxyCallId }) => ({ runId, proxyCallId, completed: true, found: true }))
      }
      const remoteProvider = makeProvider('remote:host-m34', {
        kind: 'remoteWindows',
        getCapabilities: vi.fn(async () => makeCapabilities('remote:host-m34', 'remoteWindows', {
          remoteWinFormsModes: ['embedded-stream', 'rdp-remoteapp']
        }))
      })
      const hybrid = new HybridExecutionCoordinator(localProvider, remoteProvider)
      expect(hybrid.targetId).toBe(hybridTargetIdForRemote(remoteTargetIdForHost('host-m34')))

      const router = new SsisExecutionRouter()
      router.register(hybrid)
      await router.selectTarget(hybrid.targetId)

      // Tier 1 Extension Editor via Hybrid target
      const extSvc = new SsisRemoteExtensionEditorService({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Pkg.dtsx',
            relativePath: 'Pkg.dtsx',
            targetServerVersion: 'SQLServer2022'
          }),
          invokeBackend: vi.fn(async () => ({ packageName: 'Pkg', packageXml: '<DTS:Executable />', cleanGitMode: true })) as never,
          updatePackageMetadata: vi.fn()
        },
        trust: { isTrusted: async () => true },
        router
      })
      const inspected = await extSvc.inspect({ packageId: 'pkg-1', targetKind: 'task', taskName: 'CustomTask', targetId: hybrid.targetId })
      expect(inspected.supported).toBe(true)
      expect(inspected.isRemote).toBe(true)
      expect(inspected.remoteWinFormsModes).toEqual(['embedded-stream', 'rdp-remoteapp'])
      expect(remoteProvider.inspectExtension).toHaveBeenCalledTimes(1)

      const applied = await extSvc.apply({
        packageId: 'pkg-1',
        targetKind: 'task',
        taskName: 'CustomTask',
        targetId: hybrid.targetId,
        updates: [{ name: 'Timeout', value: 30 }]
      })
      expect(applied.supported).toBe(true)
      expect(remoteProvider.applyExtensionProperties).toHaveBeenCalledTimes(1)

      // Tier 2A WinForms + input/clipboard/resize + cancel routing
      let releaseWinForms!: () => void
      vi.mocked(remoteProvider.openWinForms!).mockImplementationOnce((_params, opts) => {
        opts?.onSent?.(777, 42)
        return new Promise(resolve => {
          releaseWinForms = () => resolve({ changed: false, cancelled: true, dialogResult: 'Cancel' })
        })
      })
      const wfOpenPromise = hybrid.openWinForms({
        sessionId: 'wf-1',
        targetKind: 'task',
        targetBand: '16.0',
        packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
        stream: true
      })
      hybrid.cancel(42, 777, cancelReasons.user)
      expect(remoteProvider.cancel).toHaveBeenCalledWith(42, 777, cancelReasons.user)
      expect(localProvider.cancel).not.toHaveBeenCalled()
      releaseWinForms()
      await wfOpenPromise

      expect(await hybrid.sendWinFormsInput({ sessionId: 'wf-1', kind: 'mouseMove', x: 10, y: 20 })).toEqual({ accepted: true, active: true })
      expect(await hybrid.winFormsClipboard({ sessionId: 'wf-1', action: 'get' })).toEqual({ ok: true, active: true, action: 'get', text: 'hello' })
      expect(await hybrid.resizeWinForms({ sessionId: 'wf-1', width: 800, height: 600 })).toEqual({ resized: true, active: true, width: 800, height: 600 })

      // Delegated remote cancellation routing for validatePackage (staged), refreshMetadata, inspectExtension, applyExtensionProperties
      vi.mocked(remoteProvider.cancel!).mockClear()
      vi.mocked(localProvider.cancel!).mockClear()

      let releaseValidate!: () => void
      vi.mocked(remoteProvider.validatePackage).mockImplementationOnce((_params, opts) => {
        opts?.onSent?.(501, 11)
        return new Promise(resolve => {
          releaseValidate = () => resolve({
            ok: true,
            status: 'succeeded',
            mode: 'package',
            elapsedMs: 1,
            errorCount: 0,
            warningCount: 0,
            infoCount: 0,
            truncated: false,
            message: 'Valid',
            diagnostics: []
          })
        })
      })
      const stagedVal = await hybrid.stageSnapshot(Buffer.from('<DTS:Executable />', 'utf8'), { kind: 'package', targetBand: '16.0' })
      const valPromise = hybrid.validatePackage({
        trusted: true,
        kind: 'package',
        stageId: stagedVal.stageId,
        targetBand: '16.0'
      })
      // Wait a tick for remote stageSnapshot to finish and validatePackage onSent to fire
      await new Promise(r => setTimeout(r, 10))
      hybrid.cancel(11, 501, cancelReasons.user)
      expect(remoteProvider.cancel).toHaveBeenCalledWith(11, 501, cancelReasons.user)
      expect(localProvider.cancel).not.toHaveBeenCalled()
      releaseValidate()
      await valPromise

      vi.mocked(remoteProvider.cancel!).mockClear()
      let releaseInspect!: () => void
      vi.mocked(remoteProvider.inspectExtension!).mockImplementationOnce((_params, opts) => {
        opts?.onSent?.(602, 12)
        return new Promise(resolve => {
          releaseInspect = () => resolve({
            ok: true,
            status: 'succeeded',
            targetKind: 'task',
            targetName: 'CustomTask',
            reflectionMode: 'managedDts',
            categories: ['General'],
            properties: []
          })
        })
      })
      const inspectPromise = hybrid.inspectExtension({
        trusted: true,
        targetKind: 'task',
        targetBand: '16.0',
        packageXmlBase64: Buffer.from('<DTS:Executable />', 'utf8').toString('base64')
      })
      hybrid.cancel(12, 602, cancelReasons.user)
      expect(remoteProvider.cancel).toHaveBeenCalledWith(12, 602, cancelReasons.user)
      expect(localProvider.cancel).not.toHaveBeenCalled()
      releaseInspect()
      await inspectPromise

      // Tier 2B RemoteApp accepts hybrid:remote:<hostId> cleanly
      const createRemoteAppSession = vi.fn(async () => ({
        sessionId: 'OpaqueToken1234567890',
        rdpHost: '10.0.0.5',
        rdpPort: 3389,
        remoteAppAlias: 'VariaSsisHost',
        pipeName: 'varia-rdp-pipe',
        expiresAtUtc: new Date(Date.now() + 60_000).toISOString()
      }))
      const awaitRemoteAppSession = vi.fn(async () => ({
        changed: false,
        cancelled: true,
        dialogResult: 'Cancel'
      }))
      const fakeRdpProc = new EventEmitter() as EventEmitter & { kill: () => boolean }
      fakeRdpProc.kill = () => true
      const wfClient = new RemoteWinFormsClient({
        session: {
          resolvePackageTarget: () => ({
            packageId: 'pkg-1',
            canonicalRoot: '/ws',
            canonicalPath: '/ws/Pkg.dtsx',
            relativePath: 'Pkg.dtsx',
            targetServerVersion: 'SQLServer2022'
          }),
          invokeBackend: vi.fn(async () => ({ packageName: 'Pkg', packageXml: '<DTS:Executable />', cleanGitMode: true })) as never,
          updatePackageMetadata: vi.fn()
        },
        trust: { isTrusted: async () => true },
        router,
        registry: { createRemoteAppSession, awaitRemoteAppSession, getProfileView: vi.fn() },
        spawnRdpClient: () => fakeRdpProc
      })
      const rdpRes = await wfClient.open({
        packageId: 'pkg-1',
        targetKind: 'task',
        taskName: 'CustomTask',
        mode: 'rdp-remoteapp',
        targetId: hybrid.targetId
      })
      expect(rdpRes.supported).toBe(true)
      expect(createRemoteAppSession).toHaveBeenCalledWith('host-m34', expect.anything())
      await wfClient.cleanupAll()
    })
  })

  describe('M-35: Replay staged secret slots on Varia.Backend crash/restart', () => {
    it('replays staged projectParam, connectionPassword, and SsisConnectionsService secrets after backend restart and skips scrubbed ones', async () => {
      const dir = await makeTempDir('varia-m35-')
      const projPath = join(dir, 'App.dtproj')
      await writeFile(projPath, '<Project />', 'utf8')

      const stateListeners: Array<(state: { status: 'ready'; generation: number; pid: number }) => void> = []
      const setSecretCalls: Array<Record<string, unknown>> = []
      const unlockCalls: Array<Record<string, unknown>> = []
      const vault = new SsisProjectVault(join(dir, 'vault.json'), testCipher())
      let connectionsSvc!: SsisConnectionsService

      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === 'ssisStudio.openProject') {
              return {
                solutionSessionId: 'sol-m35',
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: true,
                hasProjectParams: true,
                projectParamCount: 1,
                sensitiveParamCount: 1,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.unlockProject') {
              unlockCalls.push(params)
              return {
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                hasProjectParams: true,
                projectParamCount: 1,
                sensitiveParamCount: 1,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.setSecret') {
              setSecretCalls.push(params)
              return { stored: true }
            }
            if (method === 'ssisStudio.closeSolution') return { closed: true }
            return {}
          }) as never,
          onState: listener => {
            stateListeners.push(listener as never)
            return () => {}
          }
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault,
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'App', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false,
        onConnectionSecretSet: (projectId, ownerId, value) => connectionsSvc.rememberSessionSecret(projectId, ownerId, value),
        onProjectSecretsCleared: projectId => projectId ? connectionsSvc.scrubProjectSecrets(projectId) : connectionsSvc.scrubAllSecrets(),
        getConnectionSecretEntries: () => connectionsSvc.sessionSecretEntries()
      })

      connectionsSvc = new SsisConnectionsService({
        session,
        backend: { request: vi.fn() as never },
        trust: { isTrusted: async () => true }
      })

      // Initial backend ready gen 1
      for (const l of stateListeners) l({ status: 'ready', generation: 1, pid: 100 })

      const ws = await session.openFromDialogPath(projPath)
      const projId = ws.projects[0]!.id
      await session.unlockProject({ projectId: projId, password: 'ProjPassword!1', rememberInVault: false, tryOtherLocked: false })

      await session.setSecret({
        projectId: projId,
        slotKind: 'projectParam',
        ownerId: 'Project.params',
        secretName: 'ApiKey',
        value: 'secret-api-key'
      })
      await session.setSecret({
        projectId: projId,
        slotKind: 'connectionPassword',
        ownerId: 'conn-1',
        secretName: 'Password',
        value: 'conn-pw-1'
      })
      // Also test direct rememberSessionSecret fallback
      connectionsSvc.rememberSessionSecret(projId, 'conn-2', 'conn-pw-2')
      // Stage and then clear a secret to verify cleared secrets are NOT replayed
      await session.setSecret({
        projectId: projId,
        slotKind: 'variable',
        ownerId: 'Pkg.dtsx',
        secretName: 'TempSecret',
        value: 'ephemeral'
      })
      session.clearStagedSecret(projId, 'variable', 'Pkg.dtsx', 'TempSecret')

      unlockCalls.length = 0
      setSecretCalls.length = 0

      // Simulate Varia.Backend crash + restart (generation 2)
      for (const l of stateListeners) l({ status: 'ready', generation: 2, pid: 200 })
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(unlockCalls).toHaveLength(1)
      expect(unlockCalls[0]?.password).toBe('ProjPassword!1')
      expect(setSecretCalls).toEqual(expect.arrayContaining([
        expect.objectContaining({ slotKind: 'projectParam', ownerId: 'Project.params', secretName: 'ApiKey', value: 'secret-api-key' }),
        expect.objectContaining({ slotKind: 'connectionPassword', ownerId: 'conn-1', secretName: 'Password', value: 'conn-pw-1' }),
        expect.objectContaining({ slotKind: 'connectionPassword', ownerId: 'conn-2', secretName: 'Password', value: 'conn-pw-2' })
      ]))
      expect(setSecretCalls.some(c => c.secretName === 'TempSecret')).toBe(false)

      // Closing solution scrubs all staged secrets so subsequent restart replays nothing
      await session.closeSolution()
      unlockCalls.length = 0
      setSecretCalls.length = 0
      for (const l of stateListeners) l({ status: 'ready', generation: 3, pid: 300 })
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(unlockCalls).toHaveLength(0)
      expect(setSecretCalls).toHaveLength(0)
    })

    it('serializes post-restart requests behind rehydration and scrubs cleared, deleted, or non-sensitive param and variable secrets', async () => {
      const dir = await makeTempDir('varia-m35-scrub-')
      const projPath = join(dir, 'App.dtproj')
      const pkgPath = join(dir, 'Pkg1.dtsx')
      await writeFile(projPath, '<Project />', 'utf8')
      await writeFile(pkgPath, '<DTS:Executable />', 'utf8')

      const stateListeners: Array<(state: { status: 'ready'; generation: number; pid: number }) => void> = []
      const callOrder: string[] = []
      const replayedSecrets: Array<Record<string, unknown>> = []
      let gateRehydrate = false
      let releaseUnlockRehydrate!: () => void
      let markUnlockRehydrateStarted!: () => void
      const unlockRehydrateStarted = new Promise<void>(resolve => { markUnlockRehydrateStarted = resolve })

      const session = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string, params: Record<string, unknown>) => {
            callOrder.push(method)
            if (method === 'ssisStudio.openProject') {
              return {
                solutionSessionId: 'sol-m35-2',
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: true,
                hasProjectParams: true,
                projectParamCount: 4,
                sensitiveParamCount: 4,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.unlockProject') {
              if (gateRehydrate) {
                markUnlockRehydrateStarted()
                await new Promise<void>(resolve => { releaseUnlockRehydrate = resolve })
              }
              return {
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                hasProjectParams: true,
                projectParamCount: 4,
                sensitiveParamCount: 4,
                packages: [{
                  name: 'Pkg1.dtsx',
                  relativePath: 'Pkg1.dtsx',
                  entryPoint: true,
                  protectionLevel: 'EncryptSensitiveWithPassword',
                  executableCount: 0,
                  hasLayoutSidecar: false
                }],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.setSecret') {
              replayedSecrets.push(params)
              return { stored: true }
            }
            if (method === 'ssisStudio.saveProjectParams') {
              const items = (params.parameters as Array<{ name: string; sensitive: boolean; dataType: number; required: boolean; description: string }>)
              return {
                projectKey: String(params.projectKey),
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                parameters: items.map((p, idx) => ({
                  id: `p-${idx}`,
                  name: p.name,
                  dataType: p.dataType,
                  dataTypeName: 'String',
                  sensitive: p.sensitive,
                  required: p.required,
                  hasValue: true,
                  value: p.sensitive ? null : 'plain',
                  description: p.description
                }))
              }
            }
            if (method === 'ssisStudio.savePackageVariables') {
              const items = (params.variables as Array<{ scopeId: string; namespace: string; name: string; dataType: number; sensitive: boolean; readOnly: boolean; raiseChangedEvent: boolean; evaluateAsExpression: boolean; expression: string }>)
              return {
                packageName: 'Pkg1',
                protectionLevel: 'EncryptSensitiveWithPassword',
                scopes: [{ id: 'scope-pkg1', name: 'Pkg1', kind: 'package', path: '\\Pkg1' }],
                variables: items.map((v, idx) => ({
                  id: `v-${idx}`,
                  dtsId: `{00000000-0000-0000-0000-00000000000${idx}}`,
                  scopeId: v.scopeId,
                  scopeName: 'Pkg1',
                  scopeKind: 'package',
                  namespace: v.namespace,
                  name: v.name,
                  dataType: v.dataType,
                  dataTypeName: 'String',
                  ssisType: 'DT_WSTR',
                  value: v.sensitive ? null : 'plain',
                  hasValue: true,
                  sensitive: v.sensitive,
                  readOnly: v.readOnly,
                  raiseChangedEvent: v.raiseChangedEvent,
                  evaluateAsExpression: v.evaluateAsExpression,
                  expression: v.expression,
                  evaluatedPreview: null,
                  evaluationError: null
                })),
                systemVariables: [],
                projectParameters: [],
                packageParameters: []
              }
            }
            if (method === 'ssisStudio.getProjectParams') {
              return {
                projectKey: String(params.projectKey),
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                parameters: []
              }
            }
            return { closed: true }
          }) as never,
          onState: listener => {
            stateListeners.push(listener as never)
            return () => {}
          }
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault: new SsisProjectVault(join(dir, 'vault.json'), testCipher()),
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'App', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false
      })

      for (const l of stateListeners) l({ status: 'ready', generation: 1, pid: 100 })
      const ws = await session.openFromDialogPath(projPath)
      const projId = ws.projects[0]!.id
      const unlocked = await session.unlockProject({ projectId: projId, password: 'Pw1!', rememberInVault: false, tryOtherLocked: false })
      const pkgId = unlocked.workspace.projects[0]!.packages[0]!.id

      // Stage projectParam secrets: cleared, deleted, toggled-off, renamed, kept
      for (const [name, value] of [
        ['ClearedParam', 'secret-cleared'],
        ['DeletedParam', 'secret-deleted'],
        ['ToggledOffParam', 'secret-toggled'],
        ['RenamedParam', 'secret-renamed'],
        ['KeptParam', 'secret-kept'],
        ['OldKey', 'secret-old'],
        ['NewKey', 'secret-new'],
        ['Left', 'secret-left'],
        ['Right', 'secret-right'],
        ['Delta', 'secret-delta']
      ] as const) {
        await session.setSecret({ projectId: projId, slotKind: 'projectParam', ownerId: 'Project.params', secretName: name, value })
      }

      const secretParam = (name: string, previousName?: string) => ({ name, ...(previousName ? { previousName } : {}), dataType: 18, sensitive: true, required: false, clearSecret: false, description: '' })
      await session.saveProjectParams({
        projectId: projId,
        parameters: [
          { ...secretParam('ClearedParam'), clearSecret: true },
          { ...secretParam('ToggledOffParam'), sensitive: false, value: 'plain' },
          secretParam('RenamedParamNew', 'RenamedParam'),
          ...['KeptParam', 'OldKey', 'NewKey', 'Left', 'Right', 'Delta'].map(name => secretParam(name))
        ]
      })
      // Set under names that their parameters no longer have when they are saved.
      for (const name of ['Interim', 'Passing']) {
        await session.setSecret({ projectId: projId, slotKind: 'projectParam', ownerId: 'Project.params', secretName: name, value: `secret-${name.toLowerCase()}` })
      }
      // One takes the name of a deleted parameter, two swap names, and a stored and a new one take the interim names.
      await session.saveProjectParams({
        projectId: projId,
        parameters: [secretParam('RenamedParamNew'), secretParam('KeptParam'), secretParam('OldKey', 'NewKey'), secretParam('Right', 'Left'), secretParam('Left', 'Right'),
          secretParam('Gamma', 'Interim'), secretParam('Interim', 'Delta'), secretParam('Omega', 'Passing'), secretParam('Passing')]
      })

      // Stage package variable secrets across pkg1 scope and another package's scope
      for (const [scopeId, name, value] of [
        ['scope-pkg1', 'ClearedVar', 'v-cleared'],
        ['scope-pkg1', 'DeletedVar', 'v-deleted'],
        ['scope-pkg1', 'ToggledOffVar', 'v-toggled'],
        ['scope-pkg1', 'KeptVar', 'v-kept'],
        ['scope-other-pkg', 'OtherPkgVar', 'v-other-pkg']
      ] as const) {
        await session.setSecret({ projectId: projId, slotKind: 'variable', ownerId: scopeId, secretName: name, value })
      }

      await session.savePackageVariables({
        projectId: projId,
        packageId: pkgId,
        variables: [
          { scopeId: 'scope-pkg1', namespace: 'User', name: 'ClearedVar', dataType: 8, sensitive: true, clearSecret: true, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' },
          { scopeId: 'scope-pkg1', namespace: 'User', name: 'ToggledOffVar', dataType: 8, value: 'plain', sensitive: false, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' },
          { scopeId: 'scope-pkg1', namespace: 'User', name: 'KeptVar', dataType: 8, sensitive: true, clearSecret: false, readOnly: false, raiseChangedEvent: false, evaluateAsExpression: false, expression: '' }
        ]
      })

      // Simulate backend restart with gated rehydration and an immediate post-restart RPC
      callOrder.length = 0
      replayedSecrets.length = 0
      gateRehydrate = true
      for (const l of stateListeners) l({ status: 'ready', generation: 2, pid: 200 })
      await unlockRehydrateStarted

      const postRestartParamsPromise = session.getProjectParams(projId)
      // Give microtasks a chance: getProjectParams MUST still be waiting behind rehydration
      await new Promise(r => setTimeout(r, 10))
      expect(callOrder).toEqual(['ssisStudio.unlockProject'])

      releaseUnlockRehydrate()
      await postRestartParamsPromise

      // Order MUST be unlockProject -> all setSecret replays -> getProjectParams
      expect(callOrder[0]).toBe('ssisStudio.unlockProject')
      expect(callOrder[callOrder.length - 1]).toBe('ssisStudio.getProjectParams')
      expect(callOrder.slice(1, -1).every(m => m === 'ssisStudio.setSecret')).toBe(true)

      // Only surviving secrets were replayed; cleared/deleted/toggled-off/old-renamed secrets are NEVER resurrected
      const replayedNames = replayedSecrets.map(s => `${s.slotKind}:${s.ownerId}:${s.secretName}`).sort()
      expect(replayedNames).toEqual([
        'projectParam:Project.params:Gamma',
        'projectParam:Project.params:Interim',
        'projectParam:Project.params:KeptParam',
        'projectParam:Project.params:Left',
        'projectParam:Project.params:OldKey',
        'projectParam:Project.params:Omega',
        'projectParam:Project.params:RenamedParamNew',
        'projectParam:Project.params:Right',
        'variable:scope-other-pkg:OtherPkgVar',
        'variable:scope-pkg1:KeptVar'
      ])
      const replayedValues = Object.fromEntries(replayedSecrets.map(s => [s.secretName, s.value]))
      expect(replayedValues).toMatchObject({ OldKey: 'secret-new', Right: 'secret-left', Left: 'secret-right', Gamma: 'secret-interim', Interim: 'secret-delta', Omega: 'secret-passing', RenamedParamNew: 'secret-renamed' })

      // Back-to-back backend restarts (gen 2 -> gen 3 while gen 2 rehydrate is still in-flight):
      // a caller suspended on gen 2's rehydratePromise MUST also wait for gen 3's chained rehydratePromise before dispatching.
      const unlockGates: Array<() => void> = []
      const unlockStartedSignals: Array<() => void> = []
      const nextUnlockStarted = (): Promise<void> => new Promise<void>(resolve => { unlockStartedSignals.push(resolve) })
      const b2bOrder: string[] = []
      const b2bListeners: Array<(state: { status: 'ready'; generation: number; pid: number }) => void> = []
      let b2bUnlockCount = 0
      const b2bSession = new SsisStudioSessionService({
        backend: {
          request: vi.fn(async (method: string) => {
            b2bOrder.push(method)
            if (method === 'ssisStudio.openProject') {
              return {
                solutionSessionId: 'sol-b2b',
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: true,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.unlockProject') {
              b2bUnlockCount++
              if (b2bUnlockCount >= 2) {
                const sig = unlockStartedSignals.shift()
                sig?.()
                await new Promise<void>(resolve => { unlockGates.push(resolve) })
              }
              return {
                name: 'App',
                deploymentModel: 'Project',
                targetServerVersion: 'SQLServer2022',
                protectionLevel: 'EncryptSensitiveWithPassword',
                requiresPassword: true,
                locked: false,
                hasProjectParams: false,
                projectParamCount: 0,
                sensitiveParamCount: 0,
                packages: [],
                connectionManagers: [],
                externalScripts: [],
                variaLayouts: []
              }
            }
            if (method === 'ssisStudio.getProjectParams') {
              return { projectKey: 'k', protectionLevel: 'DontSaveSensitive', requiresPassword: false, locked: false, parameters: [] }
            }
            return { stored: true }
          }) as never,
          onState: listener => {
            b2bListeners.push(listener as never)
            return () => {}
          }
        },
        registry: new SsisWorkspaceRegistry(),
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault: new SsisProjectVault(join(dir, 'vault-b2b.json'), testCipher()),
        recent: {
          load: async () => {},
          list: () => [],
          add: async () => ({ id: 'r', kind: 'project', name: 'App', path: '', openedAt: '', pinned: false }),
          pathOf: () => undefined,
          setPinned: async () => {},
          remove: async () => {},
          onDidChange: () => () => {}
        } as never,
        authorizeExternalProject: async () => false
      })
      for (const l of b2bListeners) l({ status: 'ready', generation: 1, pid: 1 })
      const b2bWs = await b2bSession.openFromDialogPath(projPath)
      const b2bProjId = b2bWs.projects[0]!.id
      await b2bSession.unlockProject({ projectId: b2bProjId, password: 'Pw1!', rememberInVault: false, tryOtherLocked: false })

      b2bOrder.length = 0
      const gen2UnlockStarted = nextUnlockStarted()
      for (const l of b2bListeners) l({ status: 'ready', generation: 2, pid: 2 })
      await gen2UnlockStarted

      // Caller suspends while gen 2 rehydrate is running
      const b2bCall = b2bSession.getProjectParams(b2bProjId)
      // Back-to-back gen 3 restart chains behind gen 2
      const gen3UnlockStarted = nextUnlockStarted()
      for (const l of b2bListeners) l({ status: 'ready', generation: 3, pid: 3 })

      // Release gen 2 -> gen 3 starts; getProjectParams MUST STILL NOT dispatch yet!
      unlockGates.shift()!()
      await gen3UnlockStarted
      await new Promise(r => setTimeout(r, 10))
      expect(b2bOrder).toEqual(['ssisStudio.unlockProject', 'ssisStudio.unlockProject'])

      // Release gen 3 -> NOW getProjectParams dispatches
      unlockGates.shift()!()
      await b2bCall
      expect(b2bOrder).toEqual(['ssisStudio.unlockProject', 'ssisStudio.unlockProject', 'ssisStudio.getProjectParams'])
    })
  })

  describe('M-37: Lightweight Hot-Exit restore (activeWorkspace & validated SSIS workspace path)', () => {
    it('persists activeWorkspace & ssisWorkspace, strips raw paths from renderer schema and smoke profiles, and restores cleanly', async () => {
      const dir = await makeTempDir('varia-m37-')
      const sessionDir = join(dir, 'WorkbenchSession')
      const slnPath = join(dir, 'Warehouse.sln')
      await writeFile(slnPath, 'Microsoft Visual Studio Solution File', 'utf8')

      // Renderer schema accepts activeWorkspace but strictly rejects raw ssisWorkspace paths from renderer
      expect(sessionWriteSchema.safeParse({ documents: [], activeIndex: -1, activeWorkspace: 'ssis' }).success).toBe(true)
      expect(sessionWriteSchema.safeParse({
        documents: [],
        activeIndex: -1,
        activeWorkspace: 'ssis',
        ssisWorkspace: { kind: 'solution', path: slnPath }
      }).success).toBe(false)

      // SessionStore v5 round-trips activeWorkspace + ssisWorkspaces + ssisDocuments + ssisGroups
      const store = new SessionStore(sessionDir)
      await store.write({
        documents: [],
        activeIndex: -1,
        activeWorkspace: 'ssis',
        ssisWorkspaces: [{ kind: 'solution', path: slnPath }],
        ssisActiveWorkspaceIndex: 0,
        ssisDocuments: [{ workspaceIndex: 0, kind: 'overview', pinned: true }],
        ssisActiveIndex: 0,
        ssisGroups: {
          root: { type: 'branch', children: [{ type: 'leaf', views: [0], active: 0 }] },
          orientation: 'HORIZONTAL',
          width: 800,
          height: 600,
          activeGroup: 0
        }
      }, 1)

      const taken = await new SessionStore(sessionDir).take(true)
      expect(taken?.version).toBe(5)
      expect(taken?.activeWorkspace).toBe('ssis')
      expect(taken?.ssisWorkspaces).toEqual([{ kind: 'solution', path: slnPath }])
      expect(taken?.ssisActiveWorkspaceIndex).toBe(0)
      expect(taken?.ssisDocuments).toEqual([{ workspaceIndex: 0, kind: 'overview', pinned: true }])
      expect(taken?.ssisActiveIndex).toBe(0)
      expect(taken?.ssisGroups).toBeDefined()

      // pathsRefused (smoke profile) strips ALL FIVE SSIS fields on read
      await store.write({
        documents: [],
        activeIndex: -1,
        activeWorkspace: 'ssis',
        ssisWorkspaces: [{ kind: 'solution', path: slnPath }],
        ssisActiveWorkspaceIndex: 0,
        ssisDocuments: [{ workspaceIndex: 0, kind: 'overview', pinned: true }],
        ssisActiveIndex: 0,
        ssisGroups: {
          root: { type: 'branch', children: [{ type: 'leaf', views: [0], active: 0 }] },
          orientation: 'HORIZONTAL',
          width: 800,
          height: 600,
          activeGroup: 0
        }
      }, 2)
      const smokeTaken = await new SessionStore(sessionDir, { pathsRefused: true }).take(true)
      expect(smokeTaken?.activeWorkspace).toBe('ssis')
      expect(smokeTaken?.ssisWorkspaces).toBeUndefined()
      expect(smokeTaken?.ssisActiveWorkspaceIndex).toBeUndefined()
      expect(smokeTaken?.ssisDocuments).toBeUndefined()
      expect(smokeTaken?.ssisActiveIndex).toBeUndefined()
      expect(smokeTaken?.ssisGroups).toBeUndefined()

      // SsisStudioSessionService validates Hot-Exit path safely via registry (rejects UNC & missing files)
      const registry = new SsisWorkspaceRegistry()
      const ssisSession = new SsisStudioSessionService({
        backend: { request: vi.fn() as never },
        registry,
        trust: { isTrusted: async () => true, trust: async () => {}, revoke: async () => {} } as never,
        vault: new SsisProjectVault(join(dir, 'v.json'), testCipher()),
        recent: { load: async () => {}, list: () => [], add: async () => ({} as never), pathOf: () => undefined, setPinned: async () => {}, remove: async () => {}, onDidChange: () => () => {} } as never,
        authorizeExternalProject: async () => false
      })
      await expect(ssisSession.prepareSessionRestoreHandle('solution', '\\\\evil\\share\\Bad.sln')).rejects.toThrow(SsisPathViolationError)
      await expect(ssisSession.prepareSessionRestoreHandle('solution', join(dir, 'Missing.sln'))).rejects.toThrow(SsisPathViolationError)
      const validHandle = await ssisSession.prepareSessionRestoreHandle('solution', slnPath)
      expect(validHandle.kind).toBe('solution')

      // Renderer keptSession / reloadSession / restoreSession wire activeWorkspace & ssisRestoreToken
      const fakeDocs = {
        getSnapshot: () => ({ documents: [], activeId: '', busy: false }),
        getModel: () => undefined,
        isFilling: () => false,
        reopen: vi.fn(),
        activate: vi.fn(),
        setPinned: vi.fn()
      }
      const kept = keptSession(fakeDocs, () => undefined, { activeWorkspace: 'ssis' })
      expect(kept.session.activeWorkspace).toBe('ssis')

      const reload = reloadSession(fakeDocs, () => undefined, {
        restoreQueries: true,
        recoveryId: () => undefined,
        activeWorkspace: 'ssis',
        hasSsisWorkspace: true
      })
      expect(reload?.session.activeWorkspace).toBe('ssis')

      const restoredWorkspaces: string[] = []
      const restoredTokens: string[] = []
      await restoreSession({
        api: {
          hotExit: true,
          takeSession: async () => ({
            ok: true,
            value: {
              documents: [],
              activeIndex: -1,
              activeWorkspace: 'ssis',
              ssisRestoreToken: 'tok-m37',
              problems: [],
              restoreGeneration: 1
            }
          }),
          finishSessionRestore: async () => ({ ok: true, value: undefined })
        },
        documents: fakeDocs,
        files: { later: async fn => { await fn(undefined) }, release: async () => {}, reportError: vi.fn() },
        restoreWorkspace: ws => { restoredWorkspaces.push(ws) },
        restoreSsisWorkspace: tok => { restoredTokens.push(tok) }
      })
      expect(restoredWorkspaces).toEqual(['ssis'])
      expect(restoredTokens).toEqual(['tok-m37'])
    })
  })

  describe('L-07: Pre-handshake CA & TLS-verification SHA-256 pinning in connectPinnedHttp2', () => {
    it('aborts TLS 1.3 handshake before sending mTLS client cert to a rogue MITM server and rejects wrong leaf pin under same CA', async () => {
      const legitPki = mintCaAndLeaves('Legit Varia CA')
      const legitServer = legitPki.mintLeaf('Legit Server')
      const wrongLeafSameCa = legitPki.mintLeaf('Wrong Leaf Under Same CA')
      const clientLeaf = legitPki.mintLeaf('Varia Client')

      const roguePki = mintCaAndLeaves('Rogue Attacker CA')
      const rogueServer = roguePki.mintLeaf('Rogue MITM Server')

      // 1. Fail closed if clientCertPem is provided without caCertPem
      await expect(connectPinnedHttp2({
        host: '127.0.0.1',
        port: 1,
        serverFingerprintSha256: legitServer.fingerprintSha256,
        clientCertPem: clientLeaf.certPem,
        clientKeyPem: clientLeaf.keyPem
      })).rejects.toThrow(/CA certificate is required/i)

      // 2. Rogue MITM server requests a client cert: OpenSSL MUST abort BEFORE transmitting clientCertPem
      let rogueObservedClientCert = false
      const rogueH2 = trackServer(createSecureServer({
        key: rogueServer.keyPem,
        cert: rogueServer.certPem,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        requestCert: true,
        rejectUnauthorized: false
      }))
      rogueH2.on('secureConnection', (tlsSocket: TLSSocket) => {
        const peer = tlsSocket.getPeerCertificate(false)
        if (peer && peer.raw && peer.raw.byteLength > 0) {
          rogueObservedClientCert = true
        }
      })
      await new Promise<void>(resolve => rogueH2.listen(0, '127.0.0.1', resolve))
      const roguePort = (rogueH2.address() as { port: number }).port

      await expect(connectPinnedHttp2({
        host: '127.0.0.1',
        port: roguePort,
        serverFingerprintSha256: legitServer.fingerprintSha256,
        clientCertPem: clientLeaf.certPem,
        clientKeyPem: clientLeaf.keyPem,
        caCertPem: legitPki.caCertPem
      })).rejects.toThrow()
      expect(rogueObservedClientCert).toBe(false)

      // 3. Server signed by the SAME CA but presenting a different leaf fingerprint is rejected in checkServerIdentity before any HTTP/2 stream
      let wrongLeafStreams = 0
      const sameCaWrongLeafH2 = trackServer(createSecureServer({
        key: wrongLeafSameCa.keyPem,
        cert: wrongLeafSameCa.certPem,
        ca: legitPki.caCertPem,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        requestCert: true,
        rejectUnauthorized: true
      }))
      sameCaWrongLeafH2.on('stream', stream => {
        wrongLeafStreams++
        stream.respond({ ':status': 200 })
        stream.end()
      })
      await new Promise<void>(resolve => sameCaWrongLeafH2.listen(0, '127.0.0.1', resolve))
      const wrongLeafPort = (sameCaWrongLeafH2.address() as { port: number }).port

      await expect(connectPinnedHttp2({
        host: '127.0.0.1',
        port: wrongLeafPort,
        serverFingerprintSha256: legitServer.fingerprintSha256,
        clientCertPem: clientLeaf.certPem,
        clientKeyPem: clientLeaf.keyPem,
        caCertPem: legitPki.caCertPem
      })).rejects.toThrow(/fingerprint mismatch/i)
      expect(wrongLeafStreams).toBe(0)
    })
  })
})
