import { execFile as execFileCb } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign as cryptoSign, timingSafeEqual } from 'node:crypto'
import { access, lstat, mkdir, readFile, stat } from 'node:fs/promises'
import { connect as http2Connect, type ClientHttp2Session, type ClientHttp2Stream, type SecureClientSessionOptions } from 'node:http2'
import { connect as netConnect, isIP } from 'node:net'
import { hostname as osHostname } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { connect as tlsConnect, type DetailedPeerCertificate, type PeerCertificate, type TLSSocket } from 'node:tls'
import { promisify } from 'node:util'
import {
  isValidAllowedRootPath,
  isValidRemoteHostExecutablePath,
  isValidWindowsServiceAccount,
  normalizeSha256Fingerprint,
  parsePairingUri,
  remoteTargetIdForHost,
  ssisRemoteHostLimits,
  ssisRemoteHostSshConfigSchema,
  type SsisLocalRemoteHostPairedClient,
  type SsisLocalRemoteHostPairingCode,
  type SsisLocalRemoteHostPolicy,
  type SsisLocalRemoteHostPolicyUpdateInput,
  type SsisLocalRemoteHostStatus,
  type SsisRemoteHostCachedCapabilities,
  type SsisRemoteHostMode,
  type SsisRemoteHostPairInput,
  type SsisRemoteHostProfileView,
  type SsisRemoteHostSshConfig,
  type SsisRemoteHostsSnapshot,
  type SsisRemoteHostStatus,
  type SsisRemoteHostTestResult,
  type SsisRemoteHostTransport
} from '../../shared/ssis-studio/remote-hosts.ts'
import { quarantine, readJsonFile, writeJsonAtomic } from '../json-file'
import { profilePathsRefused } from '../sandbox-guard'
import type { SecretCipher } from '../secret-cipher'
import { scrubSsisHostEnv } from '../ssis-host/spawn-spec'
import {
  isRootedSyntax,
  nativeRealpath,
  SsisPathViolationError,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath,
  type SsisPathGuardDeps
} from '../ssis-workspace-registry'
import { SshTunnelRunner, type ActiveSshTunnel } from './ssh-tunnel'

const execFileAsync = promisify(execFileCb)
const MAX_STORE_BYTES = 2 * 1024 * 1024
const MAX_JSON_RESPONSE_BYTES = 512 * 1024

// ============================================================================
// Pure Node ASN.1 DER PKCS#10 ECDSA P-256 CSR Generator (zero npm deps)
// ============================================================================

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8 }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!
    const encoded: number[] = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      encoded.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...encoded)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtf8(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'))
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]))
}

function derIntegerZero(): Buffer {
  return Buffer.from([0x02, 0x01, 0x00])
}

function derRdn(oid: string, value: string): Buffer {
  return derSet(derSeq(derOid(oid), derUtf8(value)))
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

function sanitizeCnLabel(label: string): string {
  const clean = label.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
  return clean || 'desktop'
}

/**
 * Generates an ECDSA P-256 private key (PKCS#8 PEM) and a RFC 2986 SHA-256-signed PKCS#10 CSR PEM.
 * Verified to parse cleanly with .NET's `CertificateRequest.LoadSigningRequestPem(...)`.
 */
export function generateEcdsaP256KeyAndCsr(label: string): {
  readonly privateKeyPem: string
  readonly csrPem: string
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const cn = `varia-client-${sanitizeCnLabel(label)}`
  const subject = derSeq(
    derRdn('2.5.4.3', cn),
    derRdn('2.5.4.10', 'Varia SQL Manager')
  )
  // Attributes [0] IMPLICIT empty set (zero extensions — Varia.SsisRemoteHost strips extensions anyway).
  const emptyAttrs = Buffer.from([0xa0, 0x00])
  const certReqInfo = derSeq(derIntegerZero(), subject, spkiDer, emptyAttrs)

  // ecdsa-with-SHA256 = 1.2.840.10045.4.3.2
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'))
  const signature = cryptoSign('sha256', certReqInfo, privateKey)
  const csrDer = derSeq(certReqInfo, sigAlg, derBitString(signature))

  return { privateKeyPem, csrPem: toPem('CERTIFICATE REQUEST', csrDer) }
}

// ============================================================================
// Pinned TLS 1.3 + HTTP/2 Client (Mandatory Server SHA-256 Fingerprint Pinning)
// ============================================================================

export function verifyPinnedServerCertPeer(
  peer: Pick<PeerCertificate | DetailedPeerCertificate, 'raw'> | undefined,
  expectedSha256Hex: string
): Error | undefined {
  if (!peer || !peer.raw || peer.raw.byteLength === 0) {
    return new Error('Remote host did not present a TLS server certificate.')
  }
  const actualHex = createHash('sha256').update(peer.raw).digest('hex')
  const expectedHex = normalizeSha256Fingerprint(expectedSha256Hex)
  if (actualHex.length !== 64 || expectedHex.length !== 64) {
    return new Error('Invalid pinned server certificate SHA-256 fingerprint.')
  }
  const a = Buffer.from(actualHex, 'hex')
  const b = Buffer.from(expectedHex, 'hex')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return new Error(`Remote host TLS certificate fingerprint mismatch (expected ${expectedHex.slice(0, 16)}…, got ${actualHex.slice(0, 16)}…).`)
  }
  return undefined
}

export function verifyPinnedServerCert(socket: TLSSocket, expectedSha256Hex: string): void {
  const err = verifyPinnedServerCertPeer(socket.getPeerCertificate(false), expectedSha256Hex)
  if (err) throw err
}

export interface PinnedHttp2ConnectOptions {
  readonly host: string
  readonly port: number
  readonly serverFingerprintSha256: string
  readonly clientCertPem?: string
  readonly clientKeyPem?: string
  readonly caCertPem?: string
  readonly timeoutMs?: number
}

/**
 * Opens an authenticated TLS 1.3 HTTP/2 client session with mandatory constant-time SHA-256
 * server certificate pinning (enforced on EVERY connection — both direct mTLS and SSH tunnel!).
 *
 * Security (L-07):
 * - Whenever mTLS client credentials are presented, `caCertPem` is REQUIRED and `rejectUnauthorized: true`
 *   verifies the server chain against the pinned host CA inside OpenSSL DURING the TLS 1.3 handshake
 *   BEFORE the client certificate is ever transmitted, while `checkServerIdentity` enforces exact
 *   constant-time SHA-256 leaf fingerprint pinning synchronously during TLS verification.
 * - For initial unauthenticated pairing (no client cert / no CA yet), `createConnection` verifies the
 *   SHA-256 leaf fingerprint on TLS `secureConnect` before HTTP/2 sends its connection preface or pairing token.
 */
export function connectPinnedHttp2(options: PinnedHttp2ConnectOptions): Promise<ClientHttp2Session> {
  if (options.clientCertPem && !options.caCertPem) {
    return Promise.reject(new Error('Pinned host CA certificate is required for mTLS connections.'))
  }
  const authorityHost = options.host.includes(':') && !options.host.startsWith('[')
    ? `[${options.host}]`
    : options.host
  const url = `https://${authorityHost}:${options.port}`
  const timeoutMs = options.timeoutMs ?? 15_000
  const hasPinnedCa = Boolean(options.caCertPem)

  return new Promise<ClientHttp2Session>((resolve, reject) => {
    let settled = false
    let session: ClientHttp2Session | undefined
    const done = (err?: Error, sess?: ClientHttp2Session) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(sess!)
    }

    const socket = tlsConnect({
      host: options.host,
      port: options.port,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      rejectUnauthorized: hasPinnedCa,
      checkServerIdentity: (_host, peerCert) => verifyPinnedServerCertPeer(peerCert, options.serverFingerprintSha256),
      ALPNProtocols: ['h2'],
      ...(options.clientCertPem ? { cert: options.clientCertPem } : {}),
      ...(options.clientKeyPem ? { key: options.clientKeyPem } : {}),
      ...(options.caCertPem ? { ca: options.caCertPem } : {})
    })

    const timer = setTimeout(() => {
      try { session?.destroy() } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
      done(new Error(`Timed out connecting to remote SSIS host ${options.host}:${options.port}.`))
    }, timeoutMs)

    const onSocketError = (err: unknown) => {
      try { socket.destroy() } catch { /* ignore */ }
      done(err instanceof Error ? err : new Error(String(err)))
    }
    const onSocketClose = () => {
      done(new Error(`Remote SSIS host ${options.host}:${options.port} closed the TLS 1.3 connection during handshake.`))
    }

    socket.once('error', onSocketError)
    socket.once('close', onSocketClose)

    socket.once('secureConnect', () => {
      if (settled) {
        try { socket.destroy() } catch { /* ignore */ }
        return
      }
      try {
        verifyPinnedServerCert(socket, options.serverFingerprintSha256)
      } catch (pinError) {
        socket.removeListener('error', onSocketError)
        socket.removeListener('close', onSocketClose)
        try { socket.destroy() } catch { /* ignore */ }
        done(pinError instanceof Error ? pinError : new Error('Server certificate pin verification failed.'))
        return
      }

      // Hand the already-verified TLS 1.3 socket to HTTP/2 only AFTER CA + SHA-256 pin verification succeeded.
      socket.removeListener('error', onSocketError)
      socket.removeListener('close', onSocketClose)

      const connectOpts: SecureClientSessionOptions = {
        createConnection: () => socket
      }
      session = http2Connect(url, connectOpts)
      session.once('error', err => {
        try { session?.destroy() } catch { /* ignore */ }
        done(err instanceof Error ? err : new Error(String(err)))
      })
      session.once('close', () => {
        done(new Error(`Remote SSIS host ${options.host}:${options.port} closed the TLS 1.3 connection during handshake.`))
      })
      session.once('connect', () => {
        done(undefined, session)
      })
    })
  })
}

async function http2JsonRequest<T>(
  session: ClientHttp2Session,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 15_000,
  options?: { readonly maxResponseBytes?: number; readonly sensitive?: boolean; readonly signal?: AbortSignal }
): Promise<{ readonly status: number; readonly data: T | undefined; readonly rawText: string }> {
  const maxRespBytes = options?.maxResponseBytes ?? MAX_JSON_RESPONSE_BYTES
  const sensitive = options?.sensitive ?? false
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
    const headers: Record<string, string | number> = {
      ':method': method,
      ':path': path,
      accept: 'application/json'
    }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.byteLength
    }

    const req = session.request(headers)
    let status = 0
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const onAbort = () => finish(new Error('Remote host request canceled.'))
    if (options?.signal) {
      if (options.signal.aborted) {
        if (payload) payload.fill(0)
        try { req.close() } catch { /* ignore */ }
        reject(new Error('Remote host request canceled.'))
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbort)
      if (payload) payload.fill(0)
      if (err) {
        if (sensitive) {
          for (const c of chunks) c.fill(0)
        }
        try { req.close() } catch { /* ignore */ }
        reject(err)
        return
      }
      const joined = Buffer.concat(chunks)
      const rawText = joined.toString('utf8')
      if (sensitive) {
        joined.fill(0)
        for (const c of chunks) c.fill(0)
      }
      let data: T | undefined
      try { data = rawText ? JSON.parse(rawText) as T : undefined } catch { data = undefined }
      resolve({ status, data, rawText })
    }

    const timer = setTimeout(() => finish(new Error(`Remote host request ${method} ${path} timed out.`)), timeoutMs)

    req.on('response', resHeaders => {
      const st = resHeaders[':status']
      status = typeof st === 'number' ? st : Number(st ?? 0)
    })
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength
      if (totalBytes > maxRespBytes) {
        if (sensitive) chunk.fill(0)
        finish(new Error('Remote host JSON response exceeded maximum allowed size.'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish())
    req.on('error', err => finish(err instanceof Error ? err : new Error(String(err))))

    if (payload) req.end(payload)
    else req.end()
  })
}

// ============================================================================
// Persistent Remote Hosts Registry (SecretCipher-Protected Client Private Keys)
// ============================================================================

interface StoredRemoteHostRecord {
  readonly id: string
  readonly label: string
  readonly host: string
  readonly port: number
  readonly transport: SsisRemoteHostTransport
  readonly ssh?: SsisRemoteHostSshConfig
  readonly serverFingerprintSha256: string
  readonly clientCertPem: string
  readonly caCertPem: string
  /** Base64 of `SecretCipher.encrypt(privateKeyPem)` — NEVER plaintext! */
  readonly encryptedPrivateKeyBase64: string
  readonly clientThumbprintSha256: string
  readonly pairedAtUtc: string
  readonly certExpiresAtUtc: string
  readonly lastConnectedAtUtc?: string
  readonly lastLatencyMs?: number
  readonly status: SsisRemoteHostStatus
  readonly lastError?: string
  readonly capabilities?: SsisRemoteHostCachedCapabilities
}

interface StoredRemoteHostsFile {
  readonly version: 1
  readonly hosts: readonly StoredRemoteHostRecord[]
}

export interface DecryptedRemoteHostCredentials {
  readonly record: StoredRemoteHostRecord
  readonly clientKeyPem: string
}

export interface RemoteHostRegistryDeps {
  readonly filePath: string
  readonly cipher: SecretCipher
  readonly sshRunner?: SshTunnelRunner
  readonly onHostsChanged?: (snapshot: SsisRemoteHostsSnapshot) => void
  readonly now?: () => number
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
}

function computeStatusFromExpiry(baseStatus: SsisRemoteHostStatus, certExpiresAtUtc: string, nowMs: number): SsisRemoteHostStatus {
  if (baseStatus === 'revoked') return 'revoked'
  const expMs = Date.parse(certExpiresAtUtc)
  if (Number.isFinite(expMs)) {
    const daysLeft = (expMs - nowMs) / (24 * 60 * 60 * 1000)
    if (daysLeft <= ssisRemoteHostLimits.certRenewThresholdDays && baseStatus !== 'offline') {
      return 'cert-expiring'
    }
  }
  return baseStatus
}

function toProfileView(rec: StoredRemoteHostRecord, nowMs: number): SsisRemoteHostProfileView {
  return {
    id: rec.id,
    targetId: remoteTargetIdForHost(rec.id),
    label: rec.label,
    host: rec.host,
    port: rec.port,
    transport: rec.transport,
    ...(rec.ssh ? { ssh: rec.ssh } : {}),
    serverFingerprintSha256: rec.serverFingerprintSha256,
    clientThumbprintSha256: rec.clientThumbprintSha256,
    pairedAtUtc: rec.pairedAtUtc,
    certExpiresAtUtc: rec.certExpiresAtUtc,
    ...(rec.lastConnectedAtUtc ? { lastConnectedAtUtc: rec.lastConnectedAtUtc } : {}),
    ...(rec.lastLatencyMs !== undefined ? { lastLatencyMs: rec.lastLatencyMs } : {}),
    status: computeStatusFromExpiry(rec.status, rec.certExpiresAtUtc, nowMs),
    ...(rec.lastError ? { lastError: rec.lastError } : {}),
    ...(rec.capabilities ? { capabilities: rec.capabilities } : {})
  }
}

function parseCapabilitiesPayload(raw: Record<string, unknown> | undefined): SsisRemoteHostCachedCapabilities | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const modeRaw = String(raw.mode ?? 'userSession')
  const mode: SsisRemoteHostMode = modeRaw === 'windowsService' ? 'windowsService' : 'userSession'
  const rawBands = Array.isArray(raw.ssisBands) ? raw.ssisBands : []
  const ssisBands = rawBands
    .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'))
    .map(b => ({
      band: String(b.band ?? ''),
      sqlVersionLabel: String(b.sqlVersionLabel ?? b.band ?? ''),
      installed: Boolean(b.installed)
    }))
    .filter(b => b.band.length > 0)
  const stringArray = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  const winFormsRaw = stringArray(raw.remoteWinFormsModes)
  const remoteWinFormsModes = winFormsRaw.filter((m): m is 'embedded-stream' | 'rdp-remoteapp' =>
    m === 'embedded-stream' || m === 'rdp-remoteapp'
  )

  return {
    hostVersion: String(raw.hostVersion ?? '1.0.0'),
    os: String(raw.os ?? 'windows'),
    arch: String(raw.arch ?? 'x64'),
    machineName: String(raw.machineName ?? 'Windows Host'),
    mode,
    ssisBands,
    ...(typeof raw.highestSsisBand === 'string' && raw.highestSsisBand ? { highestSsisBand: raw.highestSsisBand } : {}),
    supports64BitRuntime: Boolean(raw.supports64BitRuntime),
    installedOleDbProviders: stringArray(raw.installedOleDbProviders),
    installedExtensions: stringArray(raw.installedExtensions),
    msdtcAvailable: Boolean(raw.msdtcAvailable),
    sessionId: typeof raw.sessionId === 'number' ? raw.sessionId : 0,
    isSession0: Boolean(raw.isSession0),
    isInteractiveUserSession: Boolean(raw.isInteractiveUserSession),
    rdsRemoteAppSupported: Boolean(raw.rdsRemoteAppSupported),
    remoteWinFormsModes
  }
}

function isTlsClientCertRejectedError(error: unknown): boolean {
  const parts: string[] = []
  if (error instanceof Error) {
    parts.push(error.message)
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string') parts.push(code)
    const cause = (error as { cause?: unknown }).cause
    if (cause instanceof Error) {
      parts.push(cause.message)
      const causeCode = (cause as NodeJS.ErrnoException).code
      if (typeof causeCode === 'string') parts.push(causeCode)
    }
  } else {
    parts.push(String(error ?? ''))
  }
  const combined = parts.join(' ').toUpperCase()
  return /BAD_CERTIFICATE|CERTIFICATE_UNKNOWN|UNKNOWN_CA|CERTIFICATE_REQUIRED|CERTIFICATE_REVOKED|TLSV13_ALERT_CERTIFICATE|TLSV1_ALERT_UNKNOWN_CA|SSLV3_ALERT_BAD_CERTIFICATE/.test(combined)
}

function validateStoredHostRecord(raw: unknown): StoredRemoteHostRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || !rec.id.trim() || rec.id.length > ssisRemoteHostLimits.maxIdChars) return null
  if (typeof rec.label !== 'string' || !rec.label.trim() || rec.label.length > ssisRemoteHostLimits.maxLabelChars) return null
  if (typeof rec.host !== 'string' || !rec.host.trim() || rec.host.length > ssisRemoteHostLimits.maxHostChars) return null
  if (typeof rec.port !== 'number' || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) return null
  if (rec.transport !== 'mtls' && rec.transport !== 'ssh-tunnel') return null
  if (typeof rec.serverFingerprintSha256 !== 'string' || normalizeSha256Fingerprint(rec.serverFingerprintSha256).length !== 64) return null
  if (typeof rec.clientCertPem !== 'string' || !rec.clientCertPem.includes('BEGIN CERTIFICATE')) return null
  if (typeof rec.caCertPem !== 'string' || !rec.caCertPem.includes('BEGIN CERTIFICATE')) return null
  if (typeof rec.encryptedPrivateKeyBase64 !== 'string' || rec.encryptedPrivateKeyBase64.length === 0) return null
  if (typeof rec.clientThumbprintSha256 !== 'string' || normalizeSha256Fingerprint(rec.clientThumbprintSha256).length !== 64) return null
  if (typeof rec.pairedAtUtc !== 'string' || typeof rec.certExpiresAtUtc !== 'string') return null
  if (rec.transport === 'ssh-tunnel') {
    const parsedSsh = ssisRemoteHostSshConfigSchema.safeParse(rec.ssh)
    if (!parsedSsh.success) return null
  }
  if (rec.capabilities && typeof rec.capabilities === 'object' && !Array.isArray(rec.capabilities)) {
    const caps = { ...(rec.capabilities as Record<string, unknown>) }
    delete caps.supports32BitRuntime
    rec.capabilities = caps
  }
  return rec as unknown as StoredRemoteHostRecord
}

/**
 * Manages paired `Varia.SsisRemoteHost` profiles on disk (`userData/ssis-remote-hosts.json`),
 * protecting all client private keys strictly via the OS credential store (`SecretCipher`) and
 * handling `/v2/pair`, `/v2/health`, `/v2/capabilities`, `/v2/renew`, and `/v2/session` over pinned mTLS HTTP/2
 * (direct or via hardened OS-`ssh` loopback tunnel).
 */
export class RemoteHostRegistry {
  private readonly filePath: string
  private readonly cipher: SecretCipher
  private readonly sshRunner: SshTunnelRunner
  private readonly onHostsChanged?: (snapshot: SsisRemoteHostsSnapshot) => void
  private readonly now: () => number
  private readonly pathsRefused: boolean
  private records = new Map<string, StoredRemoteHostRecord>()
  private readonly hostMutationEpochs = new Map<string, number>()
  private loaded = false
  private loading: Promise<void> | undefined
  private persistQueue: Promise<void> = Promise.resolve()

  constructor(deps: RemoteHostRegistryDeps) {
    this.filePath = deps.filePath
    this.cipher = deps.cipher
    this.sshRunner = deps.sshRunner ?? new SshTunnelRunner()
    this.onHostsChanged = deps.onHostsChanged
    this.now = deps.now ?? (() => Date.now())
    this.pathsRefused = deps.pathsRefused ?? profilePathsRefused(deps.smokeProfile ?? null)
  }

  private hostEpoch(hostId: string): number {
    return this.hostMutationEpochs.get(hostId) ?? 0
  }

  private bumpHostEpoch(hostId: string): number {
    const next = this.hostEpoch(hostId) + 1
    this.hostMutationEpochs.set(hostId, next)
    return next
  }

  get tunnels(): SshTunnelRunner {
    return this.sshRunner
  }

  async load(): Promise<SsisRemoteHostsSnapshot> {
    if (!this.loaded) {
      if (!this.loading) {
        this.loading = this.loadFromDisk()
          .then(() => { this.loaded = true })
          .finally(() => { this.loading = undefined })
      }
      await this.loading
    }
    return this.getSnapshot()
  }

  private async loadFromDisk(): Promise<void> {
    if (this.pathsRefused) return
    const read = await readJsonFile(this.filePath, MAX_STORE_BYTES)
    if (read.kind === 'invalid') {
      await quarantine(this.filePath).catch(() => {})
    } else if (read.kind === 'ok' && read.value && typeof read.value === 'object') {
      const parsed = read.value as Partial<StoredRemoteHostsFile>
      if (parsed.version === 1 && Array.isArray(parsed.hosts) && parsed.hosts.length <= ssisRemoteHostLimits.maxHosts) {
        let sawCorrupt = false
        for (const rawRec of parsed.hosts) {
          const valid = validateStoredHostRecord(rawRec)
          if (valid) this.records.set(valid.id, valid)
          else sawCorrupt = true
        }
        if (sawCorrupt) {
          await quarantine(this.filePath).catch(() => {})
          await this.persist().catch(() => {})
        }
      } else {
        await quarantine(this.filePath).catch(() => {})
      }
    }
  }

  async getSnapshot(): Promise<SsisRemoteHostsSnapshot> {
    if (!this.loaded) await this.load()
    const storage = await this.cipher.state()
    const nowMs = this.now()
    return {
      hosts: [...this.records.values()].map(rec => toProfileView(rec, nowMs)),
      secretStorageAvailable: storage.available,
      ...(!storage.available && storage.reason ? { secretStorageReason: storage.reason } : {})
    }
  }

  getProfileView(hostId: string): SsisRemoteHostProfileView | undefined {
    const rec = this.records.get(hostId)
    return rec ? toProfileView(rec, this.now()) : undefined
  }

  listProfileViews(): readonly SsisRemoteHostProfileView[] {
    const nowMs = this.now()
    return [...this.records.values()].map(rec => toProfileView(rec, nowMs))
  }

  async decryptCredentials(hostId: string): Promise<DecryptedRemoteHostCredentials> {
    if (!this.loaded) await this.load()
    const rec = this.records.get(hostId)
    if (!rec) throw new Error(`Remote SSIS host '${hostId}' was not found.`)
    const epoch = this.hostEpoch(hostId)
    const storage = await this.cipher.state()
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed while unlocking credentials.`)
    }
    if (!storage.available) {
      throw new Error('OS credential storage is unavailable; cannot unlock remote host client certificate key.')
    }
    const { text: clientKeyPem, reEncrypt } = await this.cipher.decrypt(Buffer.from(rec.encryptedPrivateKeyBase64, 'base64'))
    const afterDecrypt = this.records.get(hostId)
    if (!afterDecrypt || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed while unlocking credentials.`)
    }
    const keepMatchedCert = (latest: StoredRemoteHostRecord, expectedEncryptedKey: string, fallback: StoredRemoteHostRecord): StoredRemoteHostRecord => (
      latest.encryptedPrivateKeyBase64 === expectedEncryptedKey
        ? latest
        : {
          ...latest,
          clientCertPem: fallback.clientCertPem,
          caCertPem: fallback.caCertPem,
          encryptedPrivateKeyBase64: fallback.encryptedPrivateKeyBase64,
          clientThumbprintSha256: fallback.clientThumbprintSha256,
          certExpiresAtUtc: fallback.certExpiresAtUtc
        }
    )
    let finalRecord = keepMatchedCert(afterDecrypt, rec.encryptedPrivateKeyBase64, rec)
    if (reEncrypt) {
      const updatedBuf = await this.cipher.encrypt(clientKeyPem)
      const current = this.records.get(hostId)
      if (!current || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed while unlocking credentials.`)
      }
      if (current.encryptedPrivateKeyBase64 === rec.encryptedPrivateKeyBase64) {
        const reEncryptedBase64 = updatedBuf.toString('base64')
        finalRecord = { ...current, encryptedPrivateKeyBase64: reEncryptedBase64 }
        this.records.set(hostId, finalRecord)
        await this.persist()
        const afterPersist = this.records.get(hostId)
        if (!afterPersist || this.hostEpoch(hostId) !== epoch) {
          throw new Error(`Remote SSIS host '${hostId}' was removed while unlocking credentials.`)
        }
        finalRecord = keepMatchedCert(afterPersist, reEncryptedBase64, finalRecord)
      }
    }
    return { record: finalRecord, clientKeyPem }
  }

  /**
   * Pairs a new remote Windows SSIS execution host via `/v2/pair`:
   * 1. Fails closed immediately if the OS credential store (`SecretCipher`) is unavailable.
   * 2. Generates an ECDSA P-256 keypair + PKCS#10 CSR in memory.
   * 3. Connects over TLS 1.3 + HTTP/2 (direct or via hardened OS-`ssh` loopback tunnel) enforcing pinned SHA-256 fingerprint.
   * 4. Encrypts the private key via `SecretCipher` (never plaintext on disk!), stores the profile, and probes `/v2/capabilities`.
   */
  async pairHost(input: SsisRemoteHostPairInput): Promise<SsisRemoteHostProfileView> {
    if (!this.loaded) await this.load()
    if (this.records.size >= ssisRemoteHostLimits.maxHosts) {
      throw new Error(`At most ${ssisRemoteHostLimits.maxHosts} paired remote execution hosts are supported.`)
    }

    const storage = await this.cipher.state()
    if (!storage.available) {
      throw new Error('OS credential storage is unavailable. Varia refuses to store remote host client private keys in plaintext.')
    }

    const transport: SsisRemoteHostTransport = input.transport ?? 'mtls'
    let host = (input.host ?? '').trim()
    let port = input.port ?? 47921
    let fingerprint = input.serverFingerprintSha256 ? normalizeSha256Fingerprint(input.serverFingerprintSha256) : ''
    let token = (input.token ?? '').trim()

    if (input.pairingUri) {
      const parsed = parsePairingUri(input.pairingUri)
      host = parsed.host
      port = parsed.port
      fingerprint = parsed.serverFingerprintSha256
      token = parsed.token
    }

    if (!host || !fingerprint || fingerprint.length !== 64 || !token) {
      throw new Error('Pairing requires a valid varia-pair:// URI (or host, port, SHA-256 fingerprint, and single-use token).')
    }
    if (transport === 'ssh-tunnel' && !input.ssh?.sshHost) {
      throw new Error('SSH tunnel transport requires an SSH host address.')
    }

    const label = (input.label ?? '').trim() || `${host}:${port}`
    const clientLabel = `${osHostname() || 'varia'}-${label}`
    const { privateKeyPem, csrPem } = generateEcdsaP256KeyAndCsr(clientLabel)
    const encryptedPrivateKey = await this.cipher.encrypt(privateKeyPem)

    const startMs = this.now()
    const { session, cleanup } = await this.openTransportSession({
      host,
      port,
      transport,
      ssh: input.ssh ? { ...input.ssh, sshPort: input.ssh.sshPort ?? 22 } : undefined,
      serverFingerprintSha256: fingerprint
    })

    let clientCertPem = ''
    let caCertPem = ''
    let thumbprintSha256 = ''
    let expiresAtUtc = ''
    try {
      const res = await http2JsonRequest<{
        ok?: boolean
        error?: string
        message?: string
        clientCertPem?: string
        caCertPem?: string
        thumbprintSha256?: string
        expiresAtUtc?: string
      }>(session, 'POST', '/v2/pair', {
        token,
        csrPem,
        label: clientLabel,
        ...(input.validityDays ? { validityDays: input.validityDays } : {})
      })

      if (res.status !== 200 || !res.data?.ok || !res.data.clientCertPem || !res.data.caCertPem || !res.data.thumbprintSha256) {
        const msg = res.data?.message ?? res.data?.error ?? `Pairing failed with HTTP ${res.status}.`
        throw new Error(msg)
      }

      clientCertPem = res.data.clientCertPem
      caCertPem = res.data.caCertPem
      thumbprintSha256 = normalizeSha256Fingerprint(res.data.thumbprintSha256)
      expiresAtUtc = res.data.expiresAtUtc ?? new Date(this.now() + 180 * 86_400_000).toISOString()
    } finally {
      await cleanup()
    }

    const hostId = randomUUID()
    const nowIso = new Date(this.now()).toISOString()
    const baseRecord: StoredRemoteHostRecord = {
      id: hostId,
      label,
      host,
      port,
      transport,
      ...(transport === 'ssh-tunnel' && input.ssh ? { ssh: { ...input.ssh, sshPort: input.ssh.sshPort ?? 22 } } : {}),
      serverFingerprintSha256: fingerprint,
      clientCertPem,
      caCertPem,
      encryptedPrivateKeyBase64: encryptedPrivateKey.toString('base64'),
      clientThumbprintSha256: thumbprintSha256,
      pairedAtUtc: nowIso,
      certExpiresAtUtc: expiresAtUtc,
      lastConnectedAtUtc: nowIso,
      lastLatencyMs: Math.max(1, this.now() - startMs),
      status: 'connected'
    }

    this.records.set(hostId, baseRecord)
    await this.persist()

    // Immediately probe capabilities over authenticated mTLS so RunBar & Portability Analyzer have full host details.
    try {
      await this.probeCapabilities(hostId)
    } catch {
      // Keep the paired record even if immediate capability probe fails transiently.
    }

    await this.notifyChanged()
    return this.getProfileView(hostId) ?? toProfileView(baseRecord, this.now())
  }

  /** Tests connectivity (`/v2/health`) and automatically renews the client cert when within the renewal window. */
  async testHost(hostId: string): Promise<SsisRemoteHostTestResult> {
    if (!this.loaded) await this.load()
    const startMs = this.now()
    const epoch = this.hostEpoch(hostId)
    let certRenewed = false
    try {
      const creds = await this.decryptCredentials(hostId)
      const expMs = Date.parse(creds.record.certExpiresAtUtc)
      const daysLeft = Number.isFinite(expMs) ? (expMs - this.now()) / 86_400_000 : 999
      if (daysLeft <= ssisRemoteHostLimits.certRenewThresholdDays && daysLeft > 0) {
        try {
          await this.renewCertificate(hostId)
          certRenewed = true
        } catch {
          // Continue with health check using existing cert.
        }
      }

      const freshCreds = certRenewed ? await this.decryptCredentials(hostId) : creds
      if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed while testing connectivity.`)
      }
      const { session, cleanup } = await this.openAuthenticatedSession(freshCreds)
      try {
        const res = await http2JsonRequest<{
          ok?: boolean
          version?: string
          mode?: string
          activeSessions?: number
          activeRuns?: number
          maxConcurrentRuns?: number
          error?: string
          message?: string
        }>(session, 'GET', '/v2/health')

        const latencyMs = Math.max(1, this.now() - startMs)
        if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
          return { ok: false, hostId, latencyMs, status: 'offline', message: `Remote SSIS host '${hostId}' was removed while testing connectivity.` }
        }
        if (res.status === 403 || res.status === 401) {
          const msg = res.data?.message ?? 'Client certificate was revoked or rejected by the remote host.'
          await this.updateHostStatus(hostId, 'revoked', latencyMs, msg, epoch)
          return { ok: false, hostId, latencyMs, status: 'revoked', message: msg }
        }
        if (res.status !== 200 || !res.data?.ok) {
          const msg = res.data?.message ?? `Remote host health check failed (HTTP ${res.status}).`
          await this.updateHostStatus(hostId, 'offline', latencyMs, msg, epoch)
          return { ok: false, hostId, latencyMs, status: 'offline', message: msg }
        }

        const mode: SsisRemoteHostMode = res.data.mode === 'windowsService' ? 'windowsService' : 'userSession'
        await this.updateHostStatus(hostId, 'connected', latencyMs, undefined, epoch)
        return {
          ok: true,
          hostId,
          latencyMs,
          status: 'connected',
          serviceVersion: res.data.version,
          mode,
          activeSessions: res.data.activeSessions,
          activeRuns: res.data.activeRuns,
          maxConcurrentRuns: res.data.maxConcurrentRuns,
          ...(certRenewed ? { certRenewed: true } : {}),
          message: `Connected to ${freshCreds.record.label} (${mode === 'windowsService' ? 'Windows Service' : 'User-Session'}, ${latencyMs} ms).`
        }
      } finally {
        await cleanup()
      }
    } catch (error) {
      const latencyMs = Math.max(1, this.now() - startMs)
      const revoked = isTlsClientCertRejectedError(error)
      const status: SsisRemoteHostStatus = revoked ? 'revoked' : 'offline'
      const msg = revoked
        ? 'Client certificate was rejected or revoked by the remote host during TLS 1.3 handshake.'
        : (error instanceof Error ? error.message : 'Could not reach remote execution host.')
      if (this.records.has(hostId) && this.hostEpoch(hostId) === epoch) {
        await this.updateHostStatus(hostId, status, latencyMs, msg, epoch)
      }
      return { ok: false, hostId, latencyMs, status, message: msg }
    }
  }

  /** Re-probes `/v2/capabilities` over pinned mTLS and persists updated SSIS bands, drivers, extensions, and WinForms modes. */
  async probeCapabilities(hostId: string): Promise<SsisRemoteHostProfileView> {
    if (!this.loaded) await this.load()
    const startMs = this.now()
    const epoch = this.hostEpoch(hostId)
    const creds = await this.decryptCredentials(hostId)
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed during capability probe.`)
    }
    let opened: { readonly session: ClientHttp2Session; readonly cleanup: () => Promise<void> }
    try {
      opened = await this.openAuthenticatedSession(creds)
    } catch (error) {
      const latencyMs = Math.max(1, this.now() - startMs)
      const revoked = isTlsClientCertRejectedError(error)
      const msg = revoked
        ? 'Client certificate was rejected or revoked by the remote host during TLS 1.3 handshake.'
        : (error instanceof Error ? error.message : 'Capability probe failed.')
      if (this.records.has(hostId) && this.hostEpoch(hostId) === epoch) {
        await this.updateHostStatus(hostId, revoked ? 'revoked' : 'offline', latencyMs, msg, epoch)
      }
      throw new Error(msg)
    }
    const { session, cleanup } = opened
    try {
      if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during capability probe.`)
      }
      const res = await http2JsonRequest<Record<string, unknown>>(session, 'GET', '/v2/capabilities')
      const latencyMs = Math.max(1, this.now() - startMs)
      if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during capability probe.`)
      }
      if (res.status === 403 || res.status === 401) {
        await this.updateHostStatus(hostId, 'revoked', latencyMs, 'Client certificate rejected or revoked.', epoch)
        throw new Error('Client certificate was rejected or revoked by the remote host.')
      }
      if (res.status !== 200 || !res.data) {
        await this.updateHostStatus(hostId, 'offline', latencyMs, `Capability probe failed (HTTP ${res.status}).`, epoch)
        throw new Error(`Capability probe failed with HTTP ${res.status}.`)
      }
      const caps = parseCapabilitiesPayload(res.data)
      const current = this.records.get(hostId)
      if (!current || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during capability probe.`)
      }
      const nextLabel = current.label === `${current.host}:${current.port}` && caps?.machineName
        ? caps.machineName
        : current.label
      this.records.set(hostId, {
        ...current,
        label: nextLabel,
        lastConnectedAtUtc: new Date(this.now()).toISOString(),
        lastLatencyMs: latencyMs,
        status: 'connected',
        lastError: undefined,
        ...(caps ? { capabilities: caps } : {})
      })
      await this.persist()
      await this.notifyChanged()
      const view = this.getProfileView(hostId)
      if (!view || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during capability probe.`)
      }
      return view
    } catch (error) {
      const latencyMs = Math.max(1, this.now() - startMs)
      const revoked = isTlsClientCertRejectedError(error)
      const msg = revoked
        ? 'Client certificate was rejected or revoked by the remote host during TLS 1.3 handshake.'
        : (error instanceof Error ? error.message : 'Capability probe failed.')
      const current = this.records.get(hostId)
      if (current && this.hostEpoch(hostId) === epoch && current.status !== 'revoked') {
        await this.updateHostStatus(hostId, revoked ? 'revoked' : 'offline', latencyMs, msg, epoch)
      }
      throw error
    } finally {
      await cleanup()
    }
  }

  /** Renews the paired client certificate via authenticated `POST /v2/renew` using a fresh ECDSA P-256 keypair. */
  async renewCertificate(hostId: string, validityDays?: number): Promise<SsisRemoteHostProfileView> {
    if (!this.loaded) await this.load()
    const epoch = this.hostEpoch(hostId)
    const creds = await this.decryptCredentials(hostId)
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
    }
    const { privateKeyPem, csrPem } = generateEcdsaP256KeyAndCsr(creds.record.label)
    const encryptedPrivateKey = await this.cipher.encrypt(privateKeyPem)
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
    }

    const { session, cleanup } = await this.openAuthenticatedSession(creds)
    try {
      if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
      }
      const res = await http2JsonRequest<{
        ok?: boolean
        clientCertPem?: string
        caCertPem?: string
        thumbprintSha256?: string
        expiresAtUtc?: string
        error?: string
        message?: string
      }>(session, 'POST', '/v2/renew', {
        csrPem,
        ...(validityDays ? { validityDays } : {})
      })

      if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
      }

      if (res.status !== 200 || !res.data?.ok || !res.data.clientCertPem || !res.data.thumbprintSha256) {
        const msg = res.data?.message ?? res.data?.error ?? `Certificate renewal failed (HTTP ${res.status}).`
        if (res.status === 403 || res.status === 401) {
          await this.updateHostStatus(hostId, 'revoked', undefined, msg, epoch)
        }
        throw new Error(msg)
      }

      const current = this.records.get(hostId)
      if (!current || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
      }
      this.records.set(hostId, {
        ...current,
        clientCertPem: res.data.clientCertPem,
        ...(res.data.caCertPem ? { caCertPem: res.data.caCertPem } : {}),
        encryptedPrivateKeyBase64: encryptedPrivateKey.toString('base64'),
        clientThumbprintSha256: normalizeSha256Fingerprint(res.data.thumbprintSha256),
        certExpiresAtUtc: res.data.expiresAtUtc ?? current.certExpiresAtUtc,
        status: 'connected',
        lastError: undefined
      })
      await this.persist()
      await this.notifyChanged()
      const view = this.getProfileView(hostId)
      if (!view || this.hostEpoch(hostId) !== epoch) {
        throw new Error(`Remote SSIS host '${hostId}' was removed during certificate renewal.`)
      }
      return view
    } finally {
      await cleanup()
    }
  }

  /** Removes a paired remote host from the local registry (wiping its encrypted key record). */
  async removeHost(hostId: string): Promise<boolean> {
    if (!this.loaded) await this.load()
    const existed = this.records.delete(hostId)
    if (existed) {
      this.bumpHostEpoch(hostId)
      await this.persist()
      await this.notifyChanged()
    }
    return existed
  }

  /**
   * Opens a full-duplex Protocol v2 HTTP/2 stream (`POST /v2/session?band=...`) against a paired host,
   * automatically establishing an OS-`ssh` loopback tunnel when configured and enforcing pinned mTLS end-to-end.
   */
  async openRpcStream(
    hostId: string,
    targetBand?: string,
    timeoutMs = 15_000
  ): Promise<{
    readonly session: ClientHttp2Session
    readonly stream: ClientHttp2Stream
    readonly cleanup: () => Promise<void>
  }> {
    if (!this.loaded) await this.load()
    const epoch = this.hostEpoch(hostId)
    const creds = await this.decryptCredentials(hostId)
    // Auto-renew silently when approaching expiration if still valid.
    const expMs = Date.parse(creds.record.certExpiresAtUtc)
    const daysLeft = Number.isFinite(expMs) ? (expMs - this.now()) / 86_400_000 : 999
    let activeCreds = creds
    if (daysLeft <= ssisRemoteHostLimits.certRenewThresholdDays && daysLeft > 0) {
      try {
        await this.renewCertificate(hostId)
        activeCreds = await this.decryptCredentials(hostId)
      } catch {
        // Proceed with current still-valid certificate.
      }
    }
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      throw new Error(`Remote SSIS host '${hostId}' was removed while opening remote session.`)
    }

    const { session, cleanup } = await this.openAuthenticatedSession(activeCreds)
    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      await cleanup().catch(() => {})
      throw new Error(`Remote SSIS host '${hostId}' was removed while opening remote session.`)
    }
    const query = targetBand ? `?band=${encodeURIComponent(targetBand)}` : ''
    const stream = session.request({
      ':method': 'POST',
      ':path': `/v2/session${query}`,
      'content-type': 'application/x-varia-protocol-v2',
      accept: 'application/x-varia-protocol-v2'
    }, { endStream: false })

    // Wait briefly for HTTP/2 response headers so 401/403/400/timeout/close errors surface cleanly before Protocol v2 HELLO.
    await new Promise<void>((resolve, reject) => {
      let done = false
      const settle = (err?: Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        stream.off('response', onResponse)
        stream.off('error', onStreamError)
        stream.off('close', onStreamClose)
        session.off('error', onSessionError)
        session.off('close', onSessionClose)
        if (err) {
          try { stream.destroy() } catch { /* ignore */ }
          void cleanup().catch(() => {})
          reject(err)
        } else {
          resolve()
        }
      }

      const timer = setTimeout(() => {
        settle(new Error(`Timed out waiting for remote SSIS session handshake (${timeoutMs} ms).`))
      }, timeoutMs)

      const onResponse = (headers: Record<string, string | string[] | number | undefined>) => {
        const status = Number(headers[':status'] ?? 0)
        if (status === 200) {
          settle()
          return
        }
        const msg = status === 401 || status === 403
          ? 'Remote execution host rejected or revoked this client certificate.'
          : `Remote execution session refused with HTTP ${status}.`
        if (status === 401 || status === 403) {
          void this.updateHostStatus(hostId, 'revoked', undefined, msg, epoch).catch(() => {})
        }
        settle(new Error(msg))
      }

      const onStreamError = (err: unknown) => {
        settle(err instanceof Error ? err : new Error(String(err)))
      }
      const onStreamClose = () => {
        settle(new Error('Remote SSIS session stream closed before response headers arrived.'))
      }
      const onSessionError = (err: unknown) => {
        settle(err instanceof Error ? err : new Error(String(err)))
      }
      const onSessionClose = () => {
        settle(new Error('Remote SSIS HTTP/2 session closed before response headers arrived.'))
      }

      stream.once('response', onResponse)
      stream.once('error', onStreamError)
      stream.once('close', onStreamClose)
      session.once('error', onSessionError)
      session.once('close', onSessionClose)
    })

    if (!this.records.has(hostId) || this.hostEpoch(hostId) !== epoch) {
      try { stream.destroy() } catch { /* ignore */ }
      await cleanup().catch(() => {})
      throw new Error(`Remote SSIS host '${hostId}' was removed while opening remote session.`)
    }

    return { session, stream, cleanup }
  }

  /**
   * Allocates an atomically single-use Tier 2B RDS RemoteApp session (`POST /v2/winforms/remoteapp/sessions`)
   * over pinned TLS 1.3 mTLS HTTP/2 (zeroing sensitive payload buffers in finally).
   */
  async createRemoteAppSession(
    hostId: string,
    payload: {
      readonly targetKind: 'task' | 'component'
      readonly targetBand: string
      readonly packageXmlBase64: string
      readonly packagePassword?: string
      readonly allowUserKey?: boolean
      readonly taskId?: string
      readonly taskRefId?: string
      readonly taskName?: string
      readonly componentId?: string
      readonly componentName?: string
    }
  ): Promise<{
    readonly sessionId: string
    readonly expiresAtUtc: string
    readonly rdpHost: string
    readonly rdpPort: number
    readonly remoteAppAlias: string
    readonly pipeName: string
  }> {
    const creds = await this.decryptCredentials(hostId)
    const { session, cleanup } = await this.openAuthenticatedSession(creds)
    try {
      const res = await http2JsonRequest<{
        ok?: boolean
        error?: string
        message?: string
        sessionId?: string
        expiresAtUtc?: string
        rdpHost?: string
        rdpPort?: number
        remoteAppAlias?: string
        pipeName?: string
      }>(session, 'POST', '/v2/winforms/remoteapp/sessions', payload, 30_000, { sensitive: true })

      if (res.status !== 200 || !res.data?.ok || !res.data.sessionId || !res.data.rdpHost || !res.data.remoteAppAlias) {
        const msg = res.data?.message ?? res.data?.error ?? `RemoteApp session allocation failed (HTTP ${res.status}).`
        const err = new Error(msg) as Error & { code?: string }
        if (res.data?.error) err.code = res.data.error
        throw err
      }

      return {
        sessionId: res.data.sessionId,
        expiresAtUtc: res.data.expiresAtUtc ?? new Date(this.now() + 60_000).toISOString(),
        rdpHost: res.data.rdpHost,
        rdpPort: typeof res.data.rdpPort === 'number' ? res.data.rdpPort : 3389,
        remoteAppAlias: res.data.remoteAppAlias,
        pipeName: res.data.pipeName ?? 'Varia.SsisRemoteHost.RemoteWinForms'
      }
    } finally {
      await cleanup()
    }
  }

  /**
   * Awaits completion of a Tier 2B RDS RemoteApp session (`POST /v2/winforms/remoteapp/await`) over pinned mTLS HTTP/2,
   * returning the mutated `.dtsx` XML on OK while zeroing raw wire buffers in finally.
   */
  async awaitRemoteAppSession(
    hostId: string,
    sessionId: string,
    options?: { readonly timeoutSeconds?: number; readonly signal?: AbortSignal }
  ): Promise<{
    readonly changed: boolean
    readonly cancelled: boolean
    readonly dialogResult: string
    readonly updatedXml?: string
    readonly warnings?: readonly string[]
    readonly errors?: readonly string[]
  }> {
    const creds = await this.decryptCredentials(hostId)
    const { session, cleanup } = await this.openAuthenticatedSession(creds)
    const timeoutSeconds = options?.timeoutSeconds ?? 1800
    try {
      const res = await http2JsonRequest<{
        ok?: boolean
        error?: string
        message?: string
        changed?: boolean
        cancelled?: boolean
        dialogResult?: string
        updatedXml?: string
        warnings?: readonly string[]
        errors?: readonly string[]
      }>(
        session,
        'POST',
        '/v2/winforms/remoteapp/await',
        { sessionId, timeoutSeconds },
        (timeoutSeconds + 15) * 1000,
        {
          maxResponseBytes: 24 * 1024 * 1024,
          sensitive: true,
          signal: options?.signal
        }
      )

      if (res.status !== 200 || !res.data?.ok) {
        const msg = res.data?.message ?? res.data?.error ?? `RemoteApp await failed (HTTP ${res.status}).`
        const err = new Error(msg) as Error & { code?: string }
        if (res.data?.error) err.code = res.data.error
        throw err
      }

      return {
        changed: Boolean(res.data.changed),
        cancelled: Boolean(res.data.cancelled),
        dialogResult: res.data.dialogResult ?? (res.data.changed ? 'OK' : 'Cancel'),
        ...(res.data.updatedXml ? { updatedXml: res.data.updatedXml } : {}),
        ...(res.data.warnings ? { warnings: res.data.warnings } : {}),
        ...(res.data.errors ? { errors: res.data.errors } : {})
      }
    } finally {
      await cleanup()
    }
  }

  private async openAuthenticatedSession(creds: DecryptedRemoteHostCredentials): Promise<{
    readonly session: ClientHttp2Session
    readonly cleanup: () => Promise<void>
  }> {
    return this.openTransportSession({
      host: creds.record.host,
      port: creds.record.port,
      transport: creds.record.transport,
      ssh: creds.record.ssh,
      serverFingerprintSha256: creds.record.serverFingerprintSha256,
      clientCertPem: creds.record.clientCertPem,
      clientKeyPem: creds.clientKeyPem,
      caCertPem: creds.record.caCertPem
    })
  }

  private async openTransportSession(opts: {
    readonly host: string
    readonly port: number
    readonly transport: SsisRemoteHostTransport
    readonly ssh?: SsisRemoteHostSshConfig
    readonly serverFingerprintSha256: string
    readonly clientCertPem?: string
    readonly clientKeyPem?: string
    readonly caCertPem?: string
  }): Promise<{ readonly session: ClientHttp2Session; readonly cleanup: () => Promise<void> }> {
    let tunnel: ActiveSshTunnel | undefined
    let connectHost = opts.host
    let connectPort = opts.port

    if (opts.transport === 'ssh-tunnel') {
      if (!opts.ssh) throw new Error('SSH tunnel configuration is missing.')
      tunnel = await this.sshRunner.open({
        sshHost: opts.ssh.sshHost,
        sshPort: opts.ssh.sshPort,
        sshUser: opts.ssh.sshUser,
        identityFile: opts.ssh.identityFile,
        knownHostsFile: opts.ssh.knownHostsFile,
        remotePort: opts.port
      })
      connectHost = tunnel.localHost
      connectPort = tunnel.localPort
    }

    try {
      const session = await connectPinnedHttp2({
        host: connectHost,
        port: connectPort,
        serverFingerprintSha256: opts.serverFingerprintSha256,
        clientCertPem: opts.clientCertPem,
        clientKeyPem: opts.clientKeyPem,
        caCertPem: opts.caCertPem
      })

      let cleaned = false
      const cleanup = async () => {
        if (cleaned) return
        cleaned = true
        try {
          if (!session.closed && !session.destroyed) session.close()
        } catch { /* ignore */ }
        if (tunnel) await tunnel.close().catch(() => {})
      }

      return { session, cleanup }
    } catch (error) {
      if (tunnel) await tunnel.close().catch(() => {})
      throw error
    }
  }

  private async updateHostStatus(
    hostId: string,
    status: SsisRemoteHostStatus,
    latencyMs?: number,
    lastError?: string,
    expectedEpoch?: number
  ): Promise<void> {
    const rec = this.records.get(hostId)
    if (!rec) return
    if (expectedEpoch !== undefined && this.hostEpoch(hostId) !== expectedEpoch) return
    this.records.set(hostId, {
      ...rec,
      status,
      ...(latencyMs !== undefined ? { lastLatencyMs: latencyMs } : {}),
      ...(status === 'connected' ? { lastConnectedAtUtc: new Date(this.now()).toISOString() } : {}),
      lastError
    })
    await this.persist()
    await this.notifyChanged()
  }

  private persist(): Promise<void> {
    if (this.pathsRefused) return Promise.resolve()
    const next = this.persistQueue.then(async () => {
      const payload: StoredRemoteHostsFile = {
        version: 1,
        hosts: [...this.records.values()]
      }
      await writeJsonAtomic(this.filePath, payload, MAX_STORE_BYTES, 'Remote SSIS hosts registry exceeds maximum size.', { mode: 0o600 })
    })
    this.persistQueue = next.catch(() => {})
    return next
  }

  private async notifyChanged(): Promise<void> {
    if (!this.onHostsChanged) return
    this.onHostsChanged(await this.getSnapshot())
  }
}

// ============================================================================
// Local Windows Remote Execution Host Manager (Tools › Options)
// ============================================================================

export interface LocalWindowsRemoteHostManagerDeps {
  readonly platform?: NodeJS.Platform
  readonly dataDir?: string
  readonly stateFilePath?: string
  readonly smokeProfile?: string | null
  readonly defaultExecutablePaths?: readonly string[]
  readonly execFile?: (
    file: string,
    args: readonly string[],
    options?: { readonly env?: NodeJS.ProcessEnv }
  ) => Promise<{ stdout: string; stderr: string }>
  readonly probeRunning?: (host: string, port: number) => Promise<boolean>
  readonly pickExecutablePath?: () => Promise<string | null>
  readonly pathGuardDeps?: SsisPathGuardDeps
  readonly env?: NodeJS.ProcessEnv
}

interface PersistedLocalRemoteHostState {
  readonly version: 1
  readonly executablePath?: string
  readonly enabled?: boolean
}

function isLoopbackBindAddress(addr: string): boolean {
  const lower = addr.trim().toLowerCase()
  return lower === '127.0.0.1' || lower === '::1' || lower === 'localhost'
}

function probeTcpReachable(host: string, port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise(resolve => {
    const target = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
    const socket = netConnect({ host: target, port })
    const finish = (ok: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(timeoutMs, () => finish(false))
  })
}

const DEFAULT_LOCAL_POLICY: SsisLocalRemoteHostPolicy = {
  bindAddress: '127.0.0.1',
  port: 47921,
  mode: 'userSession',
  allowLanBind: false,
  allowRemoteWinForms: false,
  allowExecuteProcess: false,
  maxConcurrentRuns: 2,
  maxRunDurationSeconds: 1800,
  allowedRoots: []
}

function defaultWindowsDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) return join(localAppData, 'Varia', 'RemoteHost')
  return join(process.env.USERPROFILE ?? '.', '.varia', 'remote-host')
}

/**
 * Manages the opt-in local Windows `Varia.SsisRemoteHost.exe` daemon and policy file for
 * `Tools › Options › SQL Server Integration Services › Remote Execution Host`.
 * Guarded safely on macOS and Linux (always returns `{ supported: false, reason: 'windows-only' }`).
 */
export class LocalWindowsRemoteHostManager {
  private readonly platform: NodeJS.Platform
  private readonly dataDir: string
  private readonly policyPath: string
  private readonly stateFilePath: string
  private readonly defaultExePaths: readonly string[]
  private readonly pathsRefused: boolean
  private readonly pathGuardDeps: SsisPathGuardDeps
  private readonly pickExecutablePathFn?: () => Promise<string | null>
  private readonly runCli: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
  private readonly probeRunning: (host: string, port: number) => Promise<boolean>
  private customExePath?: string
  private enabledState = false
  private stateLoaded = false
  private stateLoading: Promise<void> | undefined
  private stateWriteQueue: Promise<void> = Promise.resolve()

  constructor(deps: LocalWindowsRemoteHostManagerDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.dataDir = deps.dataDir ?? defaultWindowsDataDir()
    this.policyPath = join(this.dataDir, 'remote-host.policy.json')
    this.stateFilePath = deps.stateFilePath ?? join(this.dataDir, 'local-remote-host-ui.json')
    this.defaultExePaths = deps.defaultExecutablePaths ?? [
      join(this.dataDir, 'Varia.SsisRemoteHost.exe'),
      join(process.cwd(), 'artifacts', 'remote-host', 'Varia.SsisRemoteHost.exe')
    ]
    this.pathsRefused = profilePathsRefused(deps.smokeProfile ?? null)
    this.pathGuardDeps = deps.pathGuardDeps ?? { platform: this.platform }
    this.pickExecutablePathFn = deps.pickExecutablePath
    const sourceEnv = deps.env
    this.runCli = async (file, args) => {
      const scrubbedEnv = scrubSsisHostEnv(sourceEnv ?? process.env)
      if (deps.execFile) {
        return deps.execFile(file, args, { env: scrubbedEnv })
      }
      const res = await execFileAsync(file, [...args], {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        env: scrubbedEnv
      })
      return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
    }
    this.probeRunning = deps.probeRunning ?? ((host, port) => probeTcpReachable(host, port))
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return
    if (!this.stateLoading) {
      this.stateLoading = this.loadStateFromDisk()
        .then(() => { this.stateLoaded = true })
        .finally(() => { this.stateLoading = undefined })
    }
    await this.stateLoading
  }

  private async loadStateFromDisk(): Promise<void> {
    if (this.pathsRefused) return
    const read = await readJsonFile(this.stateFilePath, 64 * 1024)
    if (read.kind === 'invalid') {
      await quarantine(this.stateFilePath).catch(() => {})
      return
    }
    if (read.kind !== 'ok' || !read.value || typeof read.value !== 'object') return
    const raw = read.value as Partial<PersistedLocalRemoteHostState>
    if (raw.version !== 1) return
    if (typeof raw.executablePath === 'string' && isValidRemoteHostExecutablePath(raw.executablePath)) {
      this.customExePath = raw.executablePath.trim()
    }
    if (typeof raw.enabled === 'boolean') {
      this.enabledState = raw.enabled
    }
  }

  private saveState(): Promise<void> {
    if (this.pathsRefused) return Promise.resolve()
    const next = this.stateWriteQueue.then(async () => {
      const payload: PersistedLocalRemoteHostState = {
        version: 1,
        ...(this.customExePath ? { executablePath: this.customExePath } : {}),
        enabled: this.enabledState
      }
      await writeJsonAtomic(this.stateFilePath, payload, 64 * 1024, 'Local remote host state exceeds size limit.', { mode: 0o600 })
    })
    this.stateWriteQueue = next.catch(() => {})
    return next
  }

  /**
   * Validates and canonicalizes a local `Varia.SsisRemoteHost.exe` path:
   * - Pre-realpath syntax validation (`validateRawPathSyntax`) + optional strict Windows drive/basename check.
   * - Pre-realpath multi-hop symlink inspection (`verifyNoUnsafeSymlinksBeforeRealpath`) and non-symlink `lstat`.
   * - Canonicalization via `nativeRealpath`, followed by post-realpath UNC/syntax/non-symlink/regular-file checks.
   */
  private async validateExecutableCandidate(candidate: string, requireWindowsDrive: boolean): Promise<string> {
    const trimmed = candidate.trim()
    const guardPlatform = this.pathGuardDeps.platform ?? this.platform
    const ls = this.pathGuardDeps.lstat ?? (p => lstat(p))
    const rp = this.pathGuardDeps.realpath ?? nativeRealpath
    const st = this.pathGuardDeps.stat ?? (p => stat(p))

    if (requireWindowsDrive && !isValidRemoteHostExecutablePath(trimmed)) {
      throw new SsisPathViolationError('Executable path must be an absolute local Windows drive path whose filename is Varia.SsisRemoteHost.exe (UNC, device, ADS, and traversal paths are rejected).')
    }
    validateRawPathSyntax(trimmed, true, guardPlatform)
    if (!isRootedSyntax(trimmed, guardPlatform) && !isAbsolute(trimmed)) {
      throw new SsisPathViolationError('Executable path must be an absolute local file path.')
    }

    await verifyNoUnsafeSymlinksBeforeRealpath(trimmed, this.pathGuardDeps)

    const rawInfo = await ls(trimmed)
    if (rawInfo.isSymbolicLink()) {
      throw new SsisPathViolationError('Symbolic links are prohibited for Varia.SsisRemoteHost.exe.')
    }

    const canonical = await rp(trimmed)
    validateRawPathSyntax(canonical, true, guardPlatform)
    if (canonical.startsWith('\\\\') || canonical.startsWith('//')) {
      throw new SsisPathViolationError('Network/UNC paths are prohibited for Varia.SsisRemoteHost.exe.')
    }
    if (requireWindowsDrive && !isValidRemoteHostExecutablePath(canonical)) {
      throw new SsisPathViolationError('Resolved executable path must be an absolute local Windows path ending in Varia.SsisRemoteHost.exe.')
    }

    const canonicalLstat = await ls(canonical)
    if (canonicalLstat.isSymbolicLink()) {
      throw new SsisPathViolationError('Resolved Varia.SsisRemoteHost.exe path must not be a symbolic link.')
    }
    const info = await st(canonical)
    if (!info.isFile()) {
      throw new SsisPathViolationError('Configured Varia.SsisRemoteHost.exe path does not point to an existing regular file.')
    }
    return canonical
  }

  private async policyFileExists(): Promise<boolean> {
    try {
      await access(this.policyPath)
      return true
    } catch {
      return false
    }
  }

  private async resolveExecutablePath(): Promise<string | undefined> {
    if (this.customExePath) {
      const validated = await this.validateExecutableCandidate(this.customExePath, true).catch(() => undefined)
      if (validated) return validated
    }
    const requireWinDrive = process.platform === 'win32'
    for (const candidate of this.defaultExePaths) {
      const validated = await this.validateExecutableCandidate(candidate, requireWinDrive).catch(() => undefined)
      if (validated) return validated
    }
    return undefined
  }

  /** Configures `Varia.SsisRemoteHost.exe` strictly from a main-process OS `showOpenDialog` selection. */
  async configureExecutableFromDialogPath(rawPath: string): Promise<SsisLocalRemoteHostStatus> {
    if (this.platform !== 'win32') return this.getStatus()
    await this.ensureStateLoaded()
    const canonical = await this.validateExecutableCandidate(rawPath, true)
    this.customExePath = canonical
    await this.saveState()
    return this.getStatus()
  }

  async pickExecutable(picker?: () => Promise<string | null>): Promise<SsisLocalRemoteHostStatus | null> {
    if (this.platform !== 'win32') return this.getStatus()
    const pick = picker ?? this.pickExecutablePathFn
    if (!pick) {
      throw new Error('Native file picker is unavailable for selecting Varia.SsisRemoteHost.exe.')
    }
    const selected = await pick()
    if (!selected) return null
    return this.configureExecutableFromDialogPath(selected)
  }

  private async readRawPolicyObject(): Promise<Record<string, unknown>> {
    const read = await readJsonFile(this.policyPath, 256 * 1024)
    if (read.kind !== 'ok' || !read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
      return {}
    }
    return { ...(read.value as Record<string, unknown>) }
  }

  private async readPolicy(): Promise<SsisLocalRemoteHostPolicy> {
    const raw = await this.readRawPolicyObject()
    if (Object.keys(raw).length === 0) return DEFAULT_LOCAL_POLICY
    return {
      bindAddress: typeof raw.bindAddress === 'string' && raw.bindAddress.trim() ? raw.bindAddress.trim() : DEFAULT_LOCAL_POLICY.bindAddress,
      port: typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : DEFAULT_LOCAL_POLICY.port,
      mode: raw.mode === 'windowsService' ? 'windowsService' : 'userSession',
      allowLanBind: Boolean(raw.allowLanBind),
      allowRemoteWinForms: Boolean(raw.allowRemoteWinForms),
      allowExecuteProcess: Boolean(raw.allowExecuteProcess),
      maxConcurrentRuns: typeof raw.maxConcurrentRuns === 'number' ? raw.maxConcurrentRuns : DEFAULT_LOCAL_POLICY.maxConcurrentRuns,
      maxRunDurationSeconds: typeof raw.maxRunDurationSeconds === 'number' ? raw.maxRunDurationSeconds : DEFAULT_LOCAL_POLICY.maxRunDurationSeconds,
      allowedRoots: Array.isArray(raw.allowedRoots) ? raw.allowedRoots.filter((x): x is string => typeof x === 'string') : []
    }
  }

  private async readPairedClients(): Promise<{ readonly clients: readonly SsisLocalRemoteHostPairedClient[]; readonly revokedCount: number }> {
    const pkiDir = join(this.dataDir, 'pki')
    let revoked = new Set<string>()
    try {
      const rawRevoked = await readFile(join(pkiDir, 'revoked.json'), 'utf8')
      const list = JSON.parse(rawRevoked)
      if (Array.isArray(list)) {
        revoked = new Set(list.filter((x): x is string => typeof x === 'string').map(normalizeSha256Fingerprint))
      }
    } catch { /* none yet */ }

    const clients: SsisLocalRemoteHostPairedClient[] = []
    try {
      const rawClients = await readFile(join(pkiDir, 'clients.json'), 'utf8')
      const list = JSON.parse(rawClients)
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const thumb = normalizeSha256Fingerprint(String(rec.thumbprintSha256 ?? ''))
          if (!thumb || revoked.has(thumb)) continue
          clients.push({
            thumbprintSha256: thumb,
            subject: String(rec.subject ?? ''),
            label: String(rec.label ?? 'Paired Client'),
            issuedAtUtc: String(rec.issuedAtUtc ?? ''),
            expiresAtUtc: String(rec.expiresAtUtc ?? '')
          })
        }
      }
    } catch { /* none yet */ }

    return { clients, revokedCount: revoked.size }
  }

  async getStatus(): Promise<SsisLocalRemoteHostStatus> {
    if (this.platform !== 'win32') {
      return {
        supported: false,
        reason: 'windows-only',
        enabled: false,
        installed: false,
        running: false,
        pairingArmed: false,
        policy: DEFAULT_LOCAL_POLICY,
        pairedClients: [],
        revokedCount: 0,
        message: 'Hosting Varia.SsisRemoteHost requires Windows with SQL Server Integration Services installed. Use SSIS Studio › Remote Execution Hosts… to pair this machine as a client.'
      }
    }

    await this.ensureStateLoaded()
    const policy = await this.readPolicy()
    const { clients, revokedCount } = await this.readPairedClients()
    const exePath = await this.resolveExecutablePath()
    if (!exePath) {
      return {
        supported: true,
        reason: 'binary-missing',
        enabled: false,
        installed: false,
        running: false,
        policyPath: this.policyPath,
        pairingArmed: false,
        policy,
        pairedClients: clients,
        revokedCount,
        message: 'Varia.SsisRemoteHost.exe is an opt-in standalone Windows component. Download varia-remote-host-win-x64.zip from the Varia release assets and point to it below.'
      }
    }

    const running = await this.probeRunning(policy.bindAddress, policy.port).catch(() => false)
    const enabled = this.enabledState || running

    try {
      const args = (await this.policyFileExists()) ? ['--status', '--policy', this.policyPath] : ['--status']
      const { stdout } = await this.runCli(exePath, args)
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      const caps = parseCapabilitiesPayload(parsed.capabilities as Record<string, unknown> | undefined)
      return {
        supported: true,
        enabled,
        installed: true,
        running,
        executablePath: exePath,
        policyPath: this.policyPath,
        serverFingerprintSha256: typeof parsed.serverFingerprintSha256 === 'string' ? normalizeSha256Fingerprint(parsed.serverFingerprintSha256) : undefined,
        pairingArmed: Boolean(parsed.pairingArmed),
        policy,
        pairedClients: clients,
        revokedCount,
        ...(caps ? { capabilities: caps } : {})
      }
    } catch (error) {
      return {
        supported: true,
        enabled,
        installed: true,
        running,
        executablePath: exePath,
        policyPath: this.policyPath,
        pairingArmed: false,
        policy,
        pairedClients: clients,
        revokedCount,
        message: error instanceof Error ? error.message : 'Could not query Varia.SsisRemoteHost status.'
      }
    }
  }

  async updatePolicy(input: SsisLocalRemoteHostPolicyUpdateInput): Promise<SsisLocalRemoteHostStatus> {
    if (this.platform !== 'win32') return this.getStatus()
    await this.ensureStateLoaded()

    if ('executablePath' in (input as Record<string, unknown>) && (input as Record<string, unknown>).executablePath !== undefined) {
      throw new SsisPathViolationError('Varia.SsisRemoteHost.exe cannot be set via raw IPC path; use the native OS file picker dialog.')
    }

    const existingRaw = await this.readRawPolicyObject()
    const current = await this.readPolicy()
    const nextBind = input.bindAddress !== undefined ? input.bindAddress.trim() : current.bindAddress
    const nextAllowLan = input.allowLanBind !== undefined ? input.allowLanBind : current.allowLanBind
    if (isIP(nextBind) === 0 && nextBind.toLowerCase() !== 'localhost') {
      throw new Error(`Invalid bindAddress '${nextBind}'. Must be a valid IPv4 or IPv6 address (default 127.0.0.1).`)
    }
    if (!isLoopbackBindAddress(nextBind) && !nextAllowLan) {
      throw new Error('Binding to a non-loopback address requires explicitly enabling Allow LAN interface binding.')
    }

    const nextRoots = input.allowedRoots !== undefined
      ? input.allowedRoots.map(r => r.trim()).filter(Boolean)
      : current.allowedRoots
    for (const root of nextRoots) {
      if (!isValidAllowedRootPath(root)) {
        throw new Error(`Invalid AllowedRoots entry '${root}'. Must be an absolute local Windows drive path without '..', device prefixes, or NTFS ADS.`)
      }
    }

    const next: SsisLocalRemoteHostPolicy = {
      bindAddress: nextBind,
      port: input.port !== undefined ? input.port : current.port,
      mode: input.mode !== undefined ? input.mode : current.mode,
      allowLanBind: nextAllowLan,
      allowRemoteWinForms: input.allowRemoteWinForms !== undefined ? input.allowRemoteWinForms : current.allowRemoteWinForms,
      allowExecuteProcess: input.allowExecuteProcess !== undefined ? input.allowExecuteProcess : current.allowExecuteProcess,
      maxConcurrentRuns: input.maxConcurrentRuns !== undefined ? input.maxConcurrentRuns : current.maxConcurrentRuns,
      maxRunDurationSeconds: input.maxRunDurationSeconds !== undefined ? input.maxRunDurationSeconds : current.maxRunDurationSeconds,
      allowedRoots: nextRoots
    }

    // Preserve all unknown/admin-configured top-level fields (e.g. blockedTargetHosts, mappedUserSid, maxStagedPayloadBytes, etc.),
    // while removing the retired allow32BitRuntime key on save.
    const merged: Record<string, unknown> = {
      ...existingRaw,
      ...next
    }
    delete merged.allow32BitRuntime

    await mkdir(this.dataDir, { recursive: true })
    await writeJsonAtomic(this.policyPath, merged, 256 * 1024, 'Remote host policy exceeds size limit.', { mode: 0o600 })
    return this.getStatus()
  }

  async armPairing(ttlMinutes = 10): Promise<SsisLocalRemoteHostPairingCode> {
    await this.ensureStateLoaded()
    const exePath = await this.requireWindowsExecutable()
    const args = ['--pair', '--ttl-minutes', String(Math.max(1, Math.min(60, ttlMinutes)))]
    if (await this.policyFileExists()) args.push('--policy', this.policyPath)
    const { stdout } = await this.runCli(exePath, args)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    const pairingUri = String(parsed.pairingUri ?? '')
    const serverFingerprintSha256 = normalizeSha256Fingerprint(String(parsed.serverFingerprintSha256 ?? ''))
    const expiresAtUtc = String(parsed.expiresAtUtc ?? '')
    if (!pairingUri || serverFingerprintSha256.length !== 64) {
      throw new Error('Varia.SsisRemoteHost returned an invalid pairing challenge.')
    }
    return { pairingUri, serverFingerprintSha256, expiresAtUtc }
  }

  async revokeClient(thumbprintSha256: string): Promise<SsisLocalRemoteHostStatus> {
    await this.ensureStateLoaded()
    const exePath = await this.requireWindowsExecutable()
    const normalized = normalizeSha256Fingerprint(thumbprintSha256)
    const args = ['--revoke-client', normalized]
    if (await this.policyFileExists()) args.push('--policy', this.policyPath)
    await this.runCli(exePath, args)
    return this.getStatus()
  }

  async installMode(mode: SsisRemoteHostMode, account?: string): Promise<SsisLocalRemoteHostStatus> {
    await this.ensureStateLoaded()
    const exePath = await this.requireWindowsExecutable()
    let args: string[]
    if (mode === 'windowsService') {
      const trimmedAccount = (account ?? '').trim()
      if (!trimmedAccount || !isValidWindowsServiceAccount(trimmedAccount)) {
        throw new Error('Windows Service installation requires a valid DOMAIN\\user, .\\user, or user@domain account (NT AUTHORITY\\SYSTEM, LocalSystem, whitespace, and leading "-" are refused).')
      }
      args = ['--install-service', '--account', trimmedAccount]
    } else {
      args = ['--install-user-session']
    }
    if (await this.policyFileExists()) args.push('--policy', this.policyPath)
    await this.runCli(exePath, args)
    this.enabledState = true
    await this.saveState()
    return this.getStatus()
  }

  async uninstallMode(mode: SsisRemoteHostMode): Promise<SsisLocalRemoteHostStatus> {
    await this.ensureStateLoaded()
    const exePath = await this.requireWindowsExecutable()
    const args = [mode === 'windowsService' ? '--uninstall-service' : '--uninstall-user-session']
    await this.runCli(exePath, args)
    this.enabledState = false
    await this.saveState()
    return this.getStatus()
  }

  private async requireWindowsExecutable(): Promise<string> {
    if (this.platform !== 'win32') {
      throw new Error('Local Windows Remote Execution Host management is only available on Windows.')
    }
    const exePath = await this.resolveExecutablePath()
    if (!exePath) {
      throw new Error('Varia.SsisRemoteHost.exe was not found. Download the standalone remote host archive and configure its path first.')
    }
    return exePath
  }
}
