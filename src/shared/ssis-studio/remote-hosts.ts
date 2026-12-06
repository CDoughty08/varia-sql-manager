// Shared DTOs, pairing URI parser, and strict Zod schemas for Phase 8B-2 Remote Execution Hosts,
// Local Windows Host management (Tools › Options › SQL Server Integration Services › Remote Execution Host),
// and Tier 1 Reflected Custom Extension Editing.
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import type {
  SsisExtensionApplyResult,
  SsisExtensionInspectResult,
  SsisHostTargetBand
} from '../ssis-host/methods.ts'
import type { SsisExecutionTargetCapabilities, SsisRemoteWinFormsMode } from './portability.ts'

export const ssisRemoteHostTransports = ['mtls', 'ssh-tunnel'] as const
export type SsisRemoteHostTransport = typeof ssisRemoteHostTransports[number]

export const ssisRemoteHostModes = ['userSession', 'windowsService'] as const
export type SsisRemoteHostMode = typeof ssisRemoteHostModes[number]

export const ssisRemoteHostStatuses = [
  'connected',
  'offline',
  'cert-expiring',
  'revoked',
  'unknown'
] as const
export type SsisRemoteHostStatus = typeof ssisRemoteHostStatuses[number]

export const ssisRemoteHostLimits = {
  maxHosts: 32,
  maxIdChars: 64,
  maxLabelChars: 128,
  maxHostChars: 255,
  maxTokenChars: 256,
  maxUriChars: 2048,
  maxPathChars: 1024,
  maxAllowedRoots: 64,
  maxUpdates: 256,
  maxPropertyValueChars: 1_000_000,
  certRenewThresholdDays: 14
} as const

export interface SsisRemoteHostSshConfig {
  readonly sshHost: string
  readonly sshPort: number
  readonly sshUser?: string
  readonly identityFile?: string
  readonly knownHostsFile?: string
}

export interface SsisRemoteHostBandInfo {
  readonly band: string
  readonly sqlVersionLabel: string
  readonly installed: boolean
}

export interface SsisRemoteHostCachedCapabilities {
  readonly hostVersion: string
  readonly os: string
  readonly arch: string
  readonly machineName: string
  readonly mode: SsisRemoteHostMode
  readonly ssisBands: readonly SsisRemoteHostBandInfo[]
  readonly highestSsisBand?: string
  readonly supports64BitRuntime: boolean
  readonly supports32BitRuntime: boolean
  readonly installedOleDbProviders: readonly string[]
  readonly installedExtensions: readonly string[]
  readonly msdtcAvailable: boolean
  readonly sessionId: number
  readonly isSession0: boolean
  readonly isInteractiveUserSession: boolean
  readonly rdsRemoteAppSupported: boolean
  readonly remoteWinFormsModes: readonly SsisRemoteWinFormsMode[]
}

/** Renderer-safe view of a paired remote Windows SSIS execution host (never contains private key material). */
export interface SsisRemoteHostProfileView {
  readonly id: string
  readonly targetId: string
  readonly label: string
  readonly host: string
  readonly port: number
  readonly transport: SsisRemoteHostTransport
  readonly ssh?: SsisRemoteHostSshConfig
  readonly serverFingerprintSha256: string
  readonly clientThumbprintSha256: string
  readonly pairedAtUtc: string
  readonly certExpiresAtUtc: string
  readonly lastConnectedAtUtc?: string
  readonly lastLatencyMs?: number
  readonly status: SsisRemoteHostStatus
  readonly lastError?: string
  readonly capabilities?: SsisRemoteHostCachedCapabilities
}

export interface SsisRemoteHostsSnapshot {
  readonly hosts: readonly SsisRemoteHostProfileView[]
  readonly secretStorageAvailable: boolean
  readonly secretStorageReason?: string
}

export interface SsisRemoteHostTestResult {
  readonly ok: boolean
  readonly hostId: string
  readonly latencyMs: number
  readonly status: SsisRemoteHostStatus
  readonly serviceVersion?: string
  readonly mode?: SsisRemoteHostMode
  readonly activeSessions?: number
  readonly activeRuns?: number
  readonly maxConcurrentRuns?: number
  readonly certRenewed?: boolean
  readonly message: string
}

export interface SsisParsedPairingUri {
  readonly host: string
  readonly port: number
  readonly serverFingerprintSha256: string
  readonly token: string
}

/** Local Windows host Options page types (guarded safely on non-Windows). */
export interface SsisLocalRemoteHostPolicy {
  readonly bindAddress: string
  readonly port: number
  readonly mode: SsisRemoteHostMode
  readonly allowLanBind: boolean
  readonly allow32BitRuntime: boolean
  readonly allowRemoteWinForms: boolean
  readonly allowExecuteProcess: boolean
  readonly maxConcurrentRuns: number
  readonly maxRunDurationSeconds: number
  readonly allowedRoots: readonly string[]
}

export interface SsisLocalRemoteHostPairedClient {
  readonly thumbprintSha256: string
  readonly subject: string
  readonly label: string
  readonly issuedAtUtc: string
  readonly expiresAtUtc: string
}

export interface SsisLocalRemoteHostPairingCode {
  readonly pairingUri: string
  readonly serverFingerprintSha256: string
  readonly expiresAtUtc: string
}

export interface SsisLocalRemoteHostStatus {
  readonly supported: boolean
  readonly reason?: 'windows-only' | 'binary-missing'
  readonly enabled: boolean
  readonly installed: boolean
  readonly running: boolean
  readonly executablePath?: string
  readonly policyPath?: string
  readonly serverFingerprintSha256?: string
  readonly pairingArmed: boolean
  readonly policy: SsisLocalRemoteHostPolicy
  readonly pairedClients: readonly SsisLocalRemoteHostPairedClient[]
  readonly revokedCount: number
  readonly capabilities?: SsisRemoteHostCachedCapabilities
  readonly message?: string
}

/** Tier 1 Reflected Custom Extension Editor DTOs. */
export interface SsisRemoteExtensionInspectResponse {
  readonly supported: true
  readonly targetId: string
  readonly targetLabel: string
  readonly isRemote: boolean
  readonly remoteWinFormsModes: readonly SsisRemoteWinFormsMode[]
  readonly inspect: SsisExtensionInspectResult
}

export interface SsisRemoteExtensionApplyResponse {
  readonly supported: true
  readonly targetId: string
  readonly apply: SsisExtensionApplyResult
  readonly executableCount?: number
}

export function normalizeSha256Fingerprint(raw: string): string {
  return raw.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

export function formatSha256Fingerprint(hex: string): string {
  const clean = normalizeSha256Fingerprint(hex)
  if (clean.length === 0) return ''
  return clean.toUpperCase().match(/.{1,4}/g)?.join(':') ?? clean.toUpperCase()
}

/**
 * Parses a single-use pairing URI emitted by `Varia.SsisRemoteHost --pair`:
 * `varia-pair://<host>:<port>?fp=<64-hex-sha256>&token=<base64url>`
 */
export function parsePairingUri(rawUri: string): SsisParsedPairingUri {
  const trimmed = rawUri.trim()
  if (!trimmed || trimmed.length > ssisRemoteHostLimits.maxUriChars) {
    throw new Error('Pairing URI is empty or exceeds the maximum allowed length.')
  }
  if (!/^varia-pair:\/\//i.test(trimmed)) {
    throw new Error('Pairing URI must begin with varia-pair://.')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed.replace(/^varia-pair:\/\//i, 'https://'))
  } catch {
    throw new Error('Pairing URI is not a valid varia-pair:// address.')
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').trim()
  if (!host || host.length > ssisRemoteHostLimits.maxHostChars) {
    throw new Error('Pairing URI is missing a valid host.')
  }
  const port = parsed.port ? Number(parsed.port) : 47921
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Pairing URI contains an invalid port.')
  }

  const fp = normalizeSha256Fingerprint(parsed.searchParams.get('fp') ?? '')
  if (fp.length !== 64) {
    throw new Error('Pairing URI must include a 64-character SHA-256 host fingerprint (fp=...).')
  }

  const token = (parsed.searchParams.get('token') ?? '').trim()
  if (token.length < 16 || token.length > ssisRemoteHostLimits.maxTokenChars) {
    throw new Error('Pairing URI must include a valid single-use pairing token.')
  }

  return { host, port, serverFingerprintSha256: fp, token }
}

/** Maps a cached `Varia.SsisRemoteHost` capability payload into the shared Phase 8A `SsisExecutionTargetCapabilities`. */
export function toExecutionTargetCapabilities(
  targetId: string,
  caps: SsisRemoteHostCachedCapabilities | undefined,
  latencyMs?: number
): SsisExecutionTargetCapabilities {
  const osRaw = (caps?.os ?? 'windows').toLowerCase()
  const os = osRaw === 'darwin' ? 'darwin' : osRaw === 'linux' ? 'linux' : 'win32'
  return {
    targetId,
    kind: 'remoteWindows',
    os,
    arch: caps?.arch ?? 'x64',
    ...(caps?.highestSsisBand ? { ssisBand: caps.highestSsisBand } : {}),
    supports32BitRuntime: caps?.supports32BitRuntime ?? false,
    ...(caps && caps.installedOleDbProviders.length > 0 ? { installedProviders: caps.installedOleDbProviders } : {}),
    ...(caps && caps.installedExtensions.length > 0 ? { installedExtensions: caps.installedExtensions } : {}),
    supportsWindowsAuth: true,
    supportsMsdtc: caps?.msdtcAvailable ?? false,
    supportsUnixOdbc: false,
    remoteWinFormsModes: caps?.remoteWinFormsModes ?? [],
    ...(latencyMs !== undefined ? { latencyMs } : {})
  }
}

export function remoteTargetIdForHost(hostId: string): string {
  return `remote:${hostId}`
}

const controlChars = /[\x00-\x1f\x7f]/
const sha256HexSchema = z.string().min(64).max(128).refine(
  v => normalizeSha256Fingerprint(v).length === 64,
  'Must be a 64-character SHA-256 fingerprint.'
)

export const ssisRemoteHostSshConfigSchema = z.object({
  sshHost: z.string().min(1).max(ssisRemoteHostLimits.maxHostChars).refine(
    v => !v.trim().startsWith('-') && !/[\x00-\x1f\x7f\s]/.test(v.trim()),
    'SSH host cannot start with "-" or contain whitespace/control characters.'
  ),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().min(1).max(128).refine(
    v => !v.trim().startsWith('-') && !/[\x00-\x1f\x7f\s]/.test(v.trim()),
    'SSH user cannot start with "-" or contain whitespace/control characters.'
  ).optional(),
  identityFile: z.string().min(1).max(ssisRemoteHostLimits.maxPathChars).refine(
    v => !v.trim().startsWith('-') && !controlChars.test(v),
    'Invalid SSH identity file path.'
  ).optional(),
  knownHostsFile: z.string().min(1).max(ssisRemoteHostLimits.maxPathChars).refine(
    v => !v.trim().startsWith('-') && !controlChars.test(v),
    'Invalid SSH known_hosts file path.'
  ).optional()
}).strict()

export const ssisRemoteHostPairSchema = z.object({
  label: z.string().min(1).max(ssisRemoteHostLimits.maxLabelChars).optional(),
  pairingUri: z.string().min(1).max(ssisRemoteHostLimits.maxUriChars).optional(),
  host: z.string().min(1).max(ssisRemoteHostLimits.maxHostChars).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  serverFingerprintSha256: sha256HexSchema.optional(),
  token: z.string().min(16).max(ssisRemoteHostLimits.maxTokenChars).optional(),
  transport: z.enum(ssisRemoteHostTransports).default('mtls'),
  ssh: ssisRemoteHostSshConfigSchema.optional(),
  validityDays: z.number().int().min(1).max(180).optional()
}).strict()

export const ssisRemoteHostIdSchema = z.object({
  hostId: z.string().min(1).max(ssisRemoteHostLimits.maxIdChars)
}).strict()

export const ssisLocalRemoteHostPolicyUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  bindAddress: z.string().min(1).max(64).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  mode: z.enum(ssisRemoteHostModes).optional(),
  allowLanBind: z.boolean().optional(),
  allow32BitRuntime: z.boolean().optional(),
  allowRemoteWinForms: z.boolean().optional(),
  allowExecuteProcess: z.boolean().optional(),
  maxConcurrentRuns: z.number().int().min(1).max(16).optional(),
  maxRunDurationSeconds: z.number().int().min(1).max(86400).optional(),
  allowedRoots: z.array(z.string().min(1).max(ssisRemoteHostLimits.maxPathChars)).max(ssisRemoteHostLimits.maxAllowedRoots).optional(),
  executablePath: z.string().min(1).max(ssisRemoteHostLimits.maxPathChars).optional()
}).strict()

export const ssisLocalRemoteHostArmPairSchema = z.object({
  ttlMinutes: z.number().int().min(1).max(60).optional()
}).strict()

export const ssisLocalRemoteHostRevokeSchema = z.object({
  thumbprintSha256: sha256HexSchema
}).strict()

export const ssisLocalRemoteHostInstallSchema = z.object({
  mode: z.enum(ssisRemoteHostModes),
  account: z.string().min(1).max(256).optional()
}).strict()

export const ssisRemoteExtInspectSchema = z.object({
  packageId: z.string().min(1).max(256),
  targetKind: z.enum(['task', 'component']),
  taskId: z.string().min(1).max(260).optional(),
  taskRefId: z.string().min(1).max(1024).optional(),
  taskName: z.string().min(1).max(260).optional(),
  componentId: z.string().min(1).max(260).optional(),
  componentName: z.string().min(1).max(260).optional(),
  targetId: z.string().min(1).max(128).optional()
}).strict()

export const ssisRemoteExtApplySchema = z.object({
  packageId: z.string().min(1).max(256),
  targetKind: z.enum(['task', 'component']),
  taskId: z.string().min(1).max(260).optional(),
  taskRefId: z.string().min(1).max(1024).optional(),
  taskName: z.string().min(1).max(260).optional(),
  componentId: z.string().min(1).max(260).optional(),
  componentName: z.string().min(1).max(260).optional(),
  targetId: z.string().min(1).max(128).optional(),
  cleanGitMode: z.boolean().optional(),
  updates: z.array(z.object({
    name: z.string().min(1).max(260),
    value: z.union([z.string().max(ssisRemoteHostLimits.maxPropertyValueChars), z.number(), z.boolean()]).optional(),
    isSensitive: z.boolean().optional()
  }).strict()).max(ssisRemoteHostLimits.maxUpdates)
}).strict()

export type SsisRemoteHostPairInput = z.input<typeof ssisRemoteHostPairSchema>
export type SsisRemoteHostIdInput = z.infer<typeof ssisRemoteHostIdSchema>
export type SsisLocalRemoteHostPolicyUpdateInput = z.infer<typeof ssisLocalRemoteHostPolicyUpdateSchema>
export type SsisRemoteExtInspectInput = z.infer<typeof ssisRemoteExtInspectSchema>
export type SsisRemoteExtApplyInput = z.infer<typeof ssisRemoteExtApplySchema>
export type SsisRemoteHostTargetBand = SsisHostTargetBand
