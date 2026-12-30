import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SsisHostTargetBand } from '../../shared/ssis-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import { keptOutsideVersion, ssisNotSavedMessage } from '../../shared/ssis-studio/package-files.ts'
import {
  type SsisRemoteWinFormsClipboardInput,
  type SsisRemoteWinFormsClipboardResult,
  type SsisRemoteWinFormsEvent,
  type SsisRemoteWinFormsInputCommand,
  type SsisRemoteWinFormsInputResult,
  type SsisRemoteWinFormsOpenInput,
  type SsisRemoteWinFormsOpenResult,
  type SsisRemoteWinFormsResizeInput,
  type SsisRemoteWinFormsResizeResult,
  type SsisRemoteWinFormsTile
} from '../../shared/ssis-studio/remote-winforms.ts'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { ISsisExecutionProvider, SsisExecutionRouter } from './execution-router'
import { savePackageXml, type PackageXmlSaveResult, type SsisOutsideChangeCheck } from './package-xml-save'
import type { RemoteHostRegistry } from './remote-hosts'
import type { SsisStudioSessionService } from './session'

const INLINE_THRESHOLD_BYTES = 1_500_000
const DEFAULT_RDP_GRACE_UNLINK_MS = 30_000

const FORBIDDEN_RDP_CHARS = /[\r\n\0\x01-\x1f\x7f]/
const SAFE_RDP_HOSTNAME_OR_IPV4 = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/
const SAFE_RDP_BRACKETED_IPV6 = /^\[[0-9A-Fa-f:]{2,45}\]$/
const SAFE_REMOTEAPP_ALIAS = /^[A-Za-z0-9._\-\\ ]{1,128}$/
const SAFE_OPAQUE_SESSION_ID = /^[A-Za-z0-9_-]{16,128}$/

function isValidRdpHost(host: string): boolean {
  if (!host || host.length > 255 || FORBIDDEN_RDP_CHARS.test(host)) return false
  if (SAFE_RDP_BRACKETED_IPV6.test(host)) return host.includes(':')
  if (host.includes(':') || host.includes('[') || host.includes(']')) return false
  return SAFE_RDP_HOSTNAME_OR_IPV4.test(host)
}

export class SsisRemoteWinFormsUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before opening remote Windows SSIS editors.') {
    super(message)
    this.name = 'SsisRemoteWinFormsUntrustedError'
  }
}

export interface SanitizedRdpConfig {
  readonly rdpHost: string
  readonly rdpPort: number
  readonly remoteAppAlias: string
  readonly sessionId: string
}

/**
 * Generates a hardened `.rdp` file for Tier 2B Windows Server RDS RemoteApp handoff:
 * - Strictly rejects `\r`, `\n`, `\0`, and control chars in EVERY interpolated field (zero CRLF injection!).
 * - Forces all local resource redirections OFF (`redirectdrives:i:0`, `redirectprinters:i:0`,
 *   `redirectclipboard:i:0`, `redirectcomports:i:0`, `redirectsmartcards:i:0`, `redirectposdevices:i:0`).
 * - Passes ONLY the opaque `--remote-winforms-session <sessionId>` (never secrets or XML) on the RemoteApp command line.
 */
export function buildSanitizedRdpFile(config: SanitizedRdpConfig): string {
  const host = config.rdpHost
  const alias = config.remoteAppAlias
  const sessionId = config.sessionId
  const port = config.rdpPort

  if (!isValidRdpHost(host)) {
    throw new Error('Invalid RDP host: control characters, CRLF/NUL, unbracketed IPv6, embedded port, or unsafe host syntax are forbidden.')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid RDP port: must be an integer between 1 and 65535.')
  }
  if (!alias || FORBIDDEN_RDP_CHARS.test(alias) || alias.includes('|') || !SAFE_REMOTEAPP_ALIAS.test(alias)) {
    throw new Error('Invalid RemoteApp alias: control characters, CRLF/NUL, or pipe characters are forbidden.')
  }
  if (!sessionId || FORBIDDEN_RDP_CHARS.test(sessionId) || !SAFE_OPAQUE_SESSION_ID.test(sessionId)) {
    throw new Error('Invalid RemoteApp sessionId: must be a URL-safe opaque token with zero control characters.')
  }

  const lines = [
    `full address:s:${host}:${port}`,
    'remoteapplicationmode:i:1',
    `remoteapplicationprogram:s:||${alias}`,
    `remoteapplicationcmdline:s:--remote-winforms-session ${sessionId}`,
    'disableremoteappcapscheck:i:0',
    'prompt for credentials:i:1',
    'authentication level:i:2',
    'redirectdrives:i:0',
    'drivestoredirect:s:',
    'redirectprinters:i:0',
    'redirectclipboard:i:0',
    'redirectcomports:i:0',
    'redirectsmartcards:i:0',
    'redirectposdevices:i:0',
    'devicestoredirect:s:',
    'usbdevicestoredirect:s:',
    'use multimon:i:0'
  ]
  return lines.join('\r\n') + '\r\n'
}

export interface RdpLaunchSpec {
  readonly command: string
  readonly args: readonly string[]
  /** macOS `open -a` returns immediately after handing the file to Windows App; rely on grace timer rather than exit unlink. */
  readonly isDetachedLauncher: boolean
}

export function resolveRdpClientLaunchSpec(rdpFilePath: string, platform: NodeJS.Platform = process.platform): RdpLaunchSpec {
  if (platform === 'darwin') {
    return {
      command: '/usr/bin/open',
      args: ['-a', 'Windows App', '--', rdpFilePath],
      isDetachedLauncher: true
    }
  }
  if (platform === 'linux') {
    return {
      command: 'xfreerdp3',
      args: [rdpFilePath],
      isDetachedLauncher: false
    }
  }
  return {
    command: 'mstsc.exe',
    args: [rdpFilePath],
    isDetachedLauncher: false
  }
}

export interface HardenedTempRdpHandle {
  readonly dirPath: string
  readonly filePath: string
  readonly cleanup: () => Promise<void>
}

/**
 * Writes a hardened `.rdp` file inside a private `0700` temp directory with `0600` file permissions.
 */
export async function writeHardenedTempRdpFile(
  content: string,
  baseTempDir: string = tmpdir()
): Promise<HardenedTempRdpHandle> {
  const dirPath = await mkdtemp(join(baseTempDir, 'varia-rdp-'))
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700)
  }
  const filePath = join(dirPath, `session-${randomUUID()}.rdp`)
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o600)
  }
  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await rm(dirPath, { recursive: true, force: true }).catch(() => {})
  }
  return { dirPath, filePath, cleanup }
}

export interface RdpProcessLike {
  readonly pid?: number
  once(event: 'exit' | 'error' | 'close', listener: (...args: unknown[]) => void): unknown
  kill?(signal?: NodeJS.Signals | number): boolean
}

export interface RemoteWinFormsClientDeps {
  readonly session: Pick<SsisStudioSessionService, 'resolvePackageTarget' | 'invokeBackend' | 'updatePackageMetadata'>
    & Partial<Pick<SsisStudioSessionService, 'getUnlockedProjectPassword'>>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly router: SsisExecutionRouter
  readonly registry: Pick<RemoteHostRegistry, 'createRemoteAppSession' | 'awaitRemoteAppSession' | 'getProfileView'>
  readonly outsideChanges?: SsisOutsideChangeCheck
  readonly onEvent?: (event: SsisRemoteWinFormsEvent) => void
  readonly platform?: NodeJS.Platform
  readonly tempRootDir?: string
  readonly rdpGraceUnlinkMs?: number
  readonly spawnRdpClient?: (command: string, args: readonly string[]) => RdpProcessLike
}

interface ActiveTier2Session {
  readonly sessionId: string
  readonly packageId: string
  readonly mode: 'embedded-stream' | 'rdp-remoteapp'
  readonly provider?: ISsisExecutionProvider
  generation?: number
  requestId?: number
  cancelled?: boolean
  readonly abortController?: AbortController
  readonly cleanupTemp?: () => Promise<void>
  readonly rdpProcess?: RdpProcessLike
}

interface InFlightOpen {
  readonly packageId: string
  readonly sessionIds: Set<string>
  readonly epoch: number
  aborted: boolean
  registeredActive: boolean
  readonly abortController: AbortController
}

function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2025') return '17.0'
  return '16.0'
}

function isUserKeyProtectionLevel(protectionLevel: string | undefined): boolean {
  if (!protectionLevel) return false
  const normalized = protectionLevel.trim().toLowerCase()
  return normalized === '1'
    || normalized === '4'
    || normalized === 'encryptsensitivewithuserkey'
    || normalized === 'encryptallwithuserkey'
}

function isPasswordProtectionLevel(protectionLevel: string | undefined): boolean {
  if (!protectionLevel) return false
  const normalized = protectionLevel.trim().toLowerCase()
  return normalized === '2'
    || normalized === '3'
    || normalized === 'encryptsensitivewithpassword'
    || normalized === 'encryptallwithpassword'
}

function isUserKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  if (code === 'SSIS_UNSUPPORTED_PROTECTION_LEVEL') return true
  if (code !== undefined) return false
  const msg = error instanceof Error ? error.message : ''
  return /\bUserKey\b|\bDPAPI\b/i.test(msg)
}

const NON_EMPTY_SALT_ATTR_RE = /\b(?:[A-Za-z_][\w.-]*:)?Salt\s*=\s*(?:"[^"]*\S[^"]*"|'[^']*\S[^']*')/i
const NON_EMPTY_IV_ATTR_RE = /\b(?:[A-Za-z_][\w.-]*:)?IV\s*=\s*(?:"[^"]*\S[^"]*"|'[^']*\S[^']*')/i

function hasSaltlessEncryptedData(packageXml: string): boolean {
  const trimmed = packageXml.trimStart().replace(/^\uFEFF/, '')
  if (!trimmed) return false
  const encTagRegex = /<\s*(?:[A-Za-z_][\w.-]*:)?EncryptedData\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = encTagRegex.exec(trimmed)) !== null) {
    const attrs = match[1] ?? ''
    if (!NON_EMPTY_SALT_ATTR_RE.test(attrs)) return true
  }
  return false
}

/**
 * Fallback XML detector when `readPackageXml` omits `protectionLevel` (e.g. minimal unit test mocks).
 * Detects explicit `ProtectionLevel=1/4`, root/nested saltless DPAPI `<EncryptedData>`, AND omitted default
 * `ProtectionLevel` on `<DTS:Executable>` (matching `ReadPackageXmlHandler` and ManagedDTS).
 */
function looksLikeUserKeyXml(packageXml: string): boolean {
  const trimmed = packageXml.trimStart().replace(/^\uFEFF/, '').replace(/^<\?xml[^>]*\?>\s*/i, '')
  if (!trimmed) return false
  if (hasSaltlessEncryptedData(trimmed)) return true
  if (/\b(?:DTS:)?ProtectionLevel\s*=\s*["']\s*(?:1|4|EncryptSensitiveWithUserKey|EncryptAllWithUserKey)\s*["']/i.test(trimmed)) {
    return true
  }
  if (/<(?:DTS:)?Property\b[^>]*\b(?:DTS:)?Name\s*=\s*["']ProtectionLevel["'][^>]*>\s*(?:1|4|EncryptSensitiveWithUserKey|EncryptAllWithUserKey)\s*<\/(?:DTS:)?Property>/i.test(trimmed)) {
    return true
  }
  // Check whether root is <DTS:Executable> / <Executable> with omitted ProtectionLevel (defaults to UserKey=1 in SSIS).
  const rootExecMatch = /^<\s*(?:[A-Za-z_][\w.-]*:)?Executable\b([^>]*)>/i.exec(trimmed)
  if (rootExecMatch) {
    const rootAttrs = rootExecMatch[1] ?? ''
    const hasAttrProt = /\b(?:[A-Za-z_][\w.-]*:)?ProtectionLevel\s*=/i.test(rootAttrs)
    const hasPropProt = /<(?:[A-Za-z_][\w.-]*:)?Property\b[^>]*\b(?:[A-Za-z_][\w.-]*:)?Name\s*=\s*["']ProtectionLevel["'][^>]*>/i.test(trimmed)
    const encTagRegex = /<\s*(?:[A-Za-z_][\w.-]*:)?EncryptedData\b([^>]*)>/gi
    let hasSaltedEncryptedData = false
    let encMatch: RegExpExecArray | null
    while ((encMatch = encTagRegex.exec(trimmed)) !== null) {
      if (NON_EMPTY_SALT_ATTR_RE.test(encMatch[1] ?? '')) {
        hasSaltedEncryptedData = true
        break
      }
    }
    const hasPwdPayload = hasSaltedEncryptedData
      || (NON_EMPTY_SALT_ATTR_RE.test(trimmed) && NON_EMPTY_IV_ATTR_RE.test(trimmed))
    if (!hasAttrProt && !hasPropProt && !hasPwdPayload) return true
  }
  return false
}

function isUserKeyPackageRead(readRes: { readonly protectionLevel?: string; readonly packageXml: string }): boolean {
  if (isUserKeyProtectionLevel(readRes.protectionLevel)) return true
  // Never let ProtectionLevel=2/3 mask a saltless DPAPI <EncryptedData> element!
  if (hasSaltlessEncryptedData(readRes.packageXml)) return true
  if (isPasswordProtectionLevel(readRes.protectionLevel)) return false
  if (readRes.protectionLevel) return false
  return looksLikeUserKeyXml(readRes.packageXml)
}

function createTier2AUserKeyRefusalError(canUseTier2B: boolean): Error {
  const msg = canUseTier2B
    ? 'UserKey (DPAPI) encrypted packages cannot be opened in the streamed Windows SSIS editor (Tier 2A). Use Tier 2B RDS RemoteApp (Windows AD user session) or local Windows SSIS instead.'
    : 'UserKey (DPAPI) encrypted packages cannot be opened in the streamed Windows SSIS editor (Tier 2A). They require local Windows SSIS or a Windows Server host configured for Tier 2B RDS RemoteApp (Windows AD user session).'
  return Object.assign(new Error(msg), { code: 'SSIS_UNSUPPORTED_PROTECTION_LEVEL' })
}

export function extractHostIdFromTargetId(targetId: string): string | null {
  if (targetId.startsWith('remote:')) return targetId.slice('remote:'.length) || null
  if (targetId.startsWith('hybrid:remote:')) return targetId.slice('hybrid:remote:'.length) || null
  return null
}

function parseRawTiles(raw: unknown): readonly SsisRemoteWinFormsTile[] {
  if (!Array.isArray(raw)) return []
  const tiles: SsisRemoteWinFormsTile[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const t = item as Record<string, unknown>
    if (typeof t.x !== 'number' || typeof t.y !== 'number' || typeof t.width !== 'number' || typeof t.height !== 'number') continue
    if (t.format !== 'png' && t.format !== 'jpeg') continue
    if (typeof t.dataBase64 !== 'string' || t.dataBase64.length === 0) continue
    tiles.push({
      x: t.x,
      y: t.y,
      width: t.width,
      height: t.height,
      format: t.format,
      dataBase64: t.dataBase64
    })
  }
  return tiles
}

/**
 * Main-process Tier 2 remote Windows SSIS editor client (PR 8B-3):
 * - Tier 2A (`embedded-stream`): Streams GDI+ PNG tiles (<= 192 KiB/event) over `ssisHost.winforms.open`
 *   and forwards off-STA `input`, `clipboard`, and `resize` RPCs.
 * - Tier 2B (`rdp-remoteapp`): Allocates an atomically single-use opaque session via mTLS HTTP/2
 *   `POST /v2/winforms/remoteapp/sessions`, launches a hardened `.rdp` file inside a `0700`/`0600` temp dir
 *   (with exit, bounded 30 s grace timer, and `will-quit` cleanup), and awaits mutated `.dtsx` XML over
 *   `POST /v2/winforms/remoteapp/await`, zeroing all sensitive buffers in `finally`.
 */
export class RemoteWinFormsClient {
  private readonly activeSessions = new Map<string, ActiveTier2Session>()
  private readonly inFlightOpens = new Set<InFlightOpen>()
  private readonly pendingRdpCleanups = new Set<() => Promise<void>>()
  private readonly graceTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly platform: NodeJS.Platform
  private readonly rdpGraceUnlinkMs: number
  private cleanupEpoch = 0

  constructor(private readonly deps: RemoteWinFormsClientDeps) {
    this.platform = deps.platform ?? process.platform
    this.rdpGraceUnlinkMs = deps.rdpGraceUnlinkMs ?? DEFAULT_RDP_GRACE_UNLINK_MS
  }

  get activeSessionCount(): number {
    return this.activeSessions.size
  }

  private isOpenInvalidated(inFlight: InFlightOpen): boolean {
    return inFlight.aborted || this.cleanupEpoch !== inFlight.epoch
  }

  private assertOpenActive(inFlight: InFlightOpen): void {
    if (this.isOpenInvalidated(inFlight)) {
      throw new Error('The remote Windows SSIS editor session was canceled because the workbench was reset or closed.')
    }
  }

  async open(input: SsisRemoteWinFormsOpenInput): Promise<SsisRemoteWinFormsOpenResult> {
    const inFlight: InFlightOpen = {
      packageId: input.packageId,
      sessionIds: new Set(input.sessionId ? [input.sessionId] : []),
      epoch: this.cleanupEpoch,
      aborted: false,
      registeredActive: false,
      abortController: new AbortController()
    }
    this.inFlightOpens.add(inFlight)
    try {
      const target = this.deps.session.resolvePackageTarget(input.packageId)
      if (!(await this.deps.trust.isTrusted(target.canonicalRoot))) {
        this.assertOpenActive(inFlight)
        throw new SsisRemoteWinFormsUntrustedError()
      }
      this.assertOpenActive(inFlight)

      const provider = this.deps.router.resolveExecutableProvider(input.targetId)
      if (!provider) {
        throw new Error('No interactive Windows or paired Remote SSIS host is available for the Windows SSIS editor.')
      }

      const caps = await this.deps.router.getProviderCapabilities(provider)
      this.assertOpenActive(inFlight)
      const supportedModes = caps.remoteWinFormsModes ?? (provider.kind === 'localWindows' ? ['embedded-stream'] : [])
      const isRemoteProvider = provider.kind === 'remoteWindows' || provider.kind === 'hybridSplit'
      const hasTier2A = supportedModes.includes('embedded-stream')
      const hasTier2B = supportedModes.includes('rdp-remoteapp')
      const requestedMode = input.mode

      if (isRemoteProvider) {
        if (requestedMode === 'auto' && !hasTier2A && !hasTier2B) {
          return {
            supported: false,
            sessionId: input.sessionId ?? randomUUID(),
            mode: 'embedded-stream',
            targetId: provider.targetId,
            targetLabel: provider.label,
            changed: false,
            cancelled: true,
            dialogResult: 'Unsupported',
            message: 'The remote Windows SSIS editor requires User-Session mode or Windows Server RDS RemoteApp (Session 0 Windows Services cannot stream interactive desktops).',
            code: 'WINFORMS_DESKTOP_UNAVAILABLE'
          }
        }
        if (requestedMode !== 'auto' && !supportedModes.includes(requestedMode)) {
          const msg = requestedMode === 'rdp-remoteapp'
            ? 'This remote host does not advertise verified Windows Server RDS RemoteApp support.'
            : 'Streaming the remote Windows SSIS editor requires User-Session mode or Windows Server RDS RemoteApp (Session 0 Windows Services cannot stream interactive desktops).'
          return {
            supported: false,
            sessionId: input.sessionId ?? randomUUID(),
            mode: requestedMode,
            targetId: provider.targetId,
            targetLabel: provider.label,
            changed: false,
            cancelled: true,
            dialogResult: 'Unsupported',
            message: msg,
            code: 'WINFORMS_DESKTOP_UNAVAILABLE'
          }
        }
      }

      const readXml = (allowUserKeyForRemoteApp: boolean) =>
        this.deps.session.invokeBackend('ssisStudio.readPackageXml', {
          ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
          ...(target.projectKey ? { projectKey: target.projectKey } : {}),
          rootPath: target.canonicalRoot,
          packagePath: target.canonicalPath,
          ...(allowUserKeyForRemoteApp ? { allowUserKeyForRemoteApp: true } : {})
        })

      let effectiveMode: 'embedded-stream' | 'rdp-remoteapp'
      let readRes: {
        readonly packageName: string
        readonly protectionLevel?: string
        readonly cleanGitMode: boolean
        readonly packageXml: string
        readonly fileSha256?: string
      }
      let isUserKeyPackage = false

      if (requestedMode === 'rdp-remoteapp' || (requestedMode === 'auto' && !hasTier2A && hasTier2B)) {
        effectiveMode = 'rdp-remoteapp'
        readRes = await readXml(isRemoteProvider)
        this.assertOpenActive(inFlight)
        isUserKeyPackage = isUserKeyPackageRead(readRes)
      } else if (requestedMode === 'auto') {
        // Probe non-UserKey read first so Tier 2A NEVER receives a UserKey package;
        // if the package uses UserKey, route to Tier 2B when available or fail closed cleanly.
        try {
          const initialRead = await readXml(false)
          this.assertOpenActive(inFlight)
          if (isUserKeyPackageRead(initialRead)) {
            if (isRemoteProvider && hasTier2B) {
              effectiveMode = 'rdp-remoteapp'
              readRes = await readXml(true)
              this.assertOpenActive(inFlight)
              isUserKeyPackage = true
            } else {
              throw createTier2AUserKeyRefusalError(false)
            }
          } else {
            effectiveMode = 'embedded-stream'
            readRes = initialRead
            isUserKeyPackage = false
          }
        } catch (err) {
          this.assertOpenActive(inFlight)
          if (!isUserKeyError(err)) throw err
          if (isRemoteProvider && hasTier2B) {
            effectiveMode = 'rdp-remoteapp'
            readRes = await readXml(true)
            this.assertOpenActive(inFlight)
            isUserKeyPackage = true
          } else {
            throw createTier2AUserKeyRefusalError(false)
          }
        }
      } else {
        // Explicit Tier 2A ('embedded-stream'): NEVER read with allowUserKeyForRemoteApp or forward UserKey packages!
        effectiveMode = 'embedded-stream'
        try {
          readRes = await readXml(false)
        } catch (err) {
          this.assertOpenActive(inFlight)
          if (isUserKeyError(err)) {
            throw createTier2AUserKeyRefusalError(isRemoteProvider && hasTier2B)
          }
          throw err
        }
        this.assertOpenActive(inFlight)
        if (isUserKeyPackageRead(readRes)) {
          throw createTier2AUserKeyRefusalError(isRemoteProvider && hasTier2B)
        }
      }

      const targetBand = targetBandFor(target.targetServerVersion)
      const effectiveCleanGit = input.cleanGitMode ?? readRes.cleanGitMode
      const packagePassword = target.projectId ? this.deps.session.getUnlockedProjectPassword?.(target.projectId) : undefined
      const targetName = input.targetKind === 'component'
        ? (input.componentName ?? input.taskName ?? 'Component')
        : (input.taskName ?? 'Task')
      const allowUserKeyForRemoteAppSave = effectiveMode === 'rdp-remoteapp' && isRemoteProvider && isUserKeyPackage

      const applyUpdatedXml = (updatedXml: string): Promise<PackageXmlSaveResult> => savePackageXml(this.deps, target, updatedXml, {
        baseSha256: readRes.fileSha256, cleanGitMode: effectiveCleanGit, allowUserKeyForRemoteApp: allowUserKeyForRemoteAppSave
      })

      this.assertOpenActive(inFlight)
      if (effectiveMode === 'rdp-remoteapp') {
        return await this.openTier2BRemoteApp(input, provider, targetBand, targetName, readRes.packageXml, packagePassword, isUserKeyPackage, applyUpdatedXml, inFlight)
      }
      return await this.openTier2AEmbeddedStream(input, provider, targetBand, targetName, readRes.packageXml, packagePassword, applyUpdatedXml, inFlight)
    } finally {
      this.inFlightOpens.delete(inFlight)
    }
  }

  private async openTier2AEmbeddedStream(
    input: SsisRemoteWinFormsOpenInput,
    provider: ISsisExecutionProvider,
    targetBand: SsisHostTargetBand,
    targetName: string,
    packageXml: string,
    packagePassword: string | undefined,
    applyUpdatedXml: (updatedXml: string) => Promise<PackageXmlSaveResult>,
    inFlight: InFlightOpen
  ): Promise<SsisRemoteWinFormsOpenResult> {
    if (!provider.openWinForms) {
      throw new Error(`${provider.label} does not support streaming the Windows SSIS editor.`)
    }
    this.assertOpenActive(inFlight)

    const sessionId = input.sessionId ?? randomUUID()
    inFlight.sessionIds.add(sessionId)
    const xmlBytes = Buffer.from(packageXml, 'utf8')
    const entry: ActiveTier2Session = {
      sessionId,
      packageId: input.packageId,
      mode: 'embedded-stream',
      provider
    }
    this.activeSessions.set(sessionId, entry)
    inFlight.registeredActive = true

    let stagedId: string | undefined
    let stagedGen: number | undefined
    try {
      let openParams: {
        readonly sessionId: string
        readonly targetKind: 'task' | 'component'
        readonly targetBand: SsisHostTargetBand
        readonly stageId?: string
        readonly packageXmlBase64?: string
        readonly packagePassword?: string
        readonly taskId?: string
        readonly taskRefId?: string
        readonly taskName?: string
        readonly componentId?: string
        readonly componentName?: string
        readonly stream: true
        readonly viewportWidth?: number
        readonly viewportHeight?: number
        readonly clientDpiScale?: number
      }

      if (xmlBytes.byteLength > INLINE_THRESHOLD_BYTES && provider.stageSnapshot) {
        const staged = await provider.stageSnapshot(xmlBytes, { kind: 'package', targetBand })
        stagedId = staged.stageId
        stagedGen = staged.generation
        entry.generation = staged.generation
        this.assertOpenActive(inFlight)
        openParams = {
          sessionId,
          targetKind: input.targetKind,
          targetBand,
          stageId: staged.stageId,
          ...(packagePassword ? { packagePassword } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {}),
          stream: true,
          ...(input.viewportWidth ? { viewportWidth: input.viewportWidth } : {}),
          ...(input.viewportHeight ? { viewportHeight: input.viewportHeight } : {}),
          ...(input.clientDpiScale ? { clientDpiScale: input.clientDpiScale } : {})
        }
      } else {
        this.assertOpenActive(inFlight)
        openParams = {
          sessionId,
          targetKind: input.targetKind,
          targetBand,
          packageXmlBase64: xmlBytes.toString('base64'),
          ...(packagePassword ? { packagePassword } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
          ...(input.taskName ? { taskName: input.taskName } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
          ...(input.componentName ? { componentName: input.componentName } : {}),
          stream: true,
          ...(input.viewportWidth ? { viewportWidth: input.viewportWidth } : {}),
          ...(input.viewportHeight ? { viewportHeight: input.viewportHeight } : {}),
          ...(input.clientDpiScale ? { clientDpiScale: input.clientDpiScale } : {})
        }
      }

      const outcome = await provider.openWinForms(openParams, {
        ...(stagedGen !== undefined ? { generation: stagedGen } : {}),
        targetBand,
        onSent: (id, gen) => {
          entry.requestId = id
          entry.generation = gen
          if (entry.cancelled || this.isOpenInvalidated(inFlight)) {
            try { provider.cancel?.(gen, id, 4) } catch { /* ignore */ }
          }
        },
        onEvent: raw => {
          this.forwardStreamEvent(raw, sessionId, provider.label, targetName)
        }
      })
      this.assertOpenActive(inFlight)

      const { executableCount, outsideChange } = outcome.changed && outcome.updatedXml ? await applyUpdatedXml(outcome.updatedXml) : {}
      const kept = keptOutsideVersion(outsideChange)
      const changed = outcome.changed && !kept

      this.emit({
        type: 'winforms.sessionClosed',
        sessionId,
        changed,
        cancelled: outcome.cancelled,
        dialogResult: outcome.dialogResult,
        ...(kept ? { message: ssisNotSavedMessage } : {})
      })

      return {
        supported: true,
        sessionId,
        mode: 'embedded-stream',
        targetId: provider.targetId,
        targetLabel: provider.label,
        changed,
        cancelled: outcome.cancelled,
        dialogResult: outcome.dialogResult,
        ...(executableCount !== undefined ? { executableCount } : {}),
        ...(outsideChange ? { outsideChange } : {}),
        ...(kept ? { message: ssisNotSavedMessage } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
        ...(outcome.errors ? { errors: outcome.errors } : {})
      }
    } catch (error) {
      if (stagedId && stagedGen !== undefined) {
        await provider.abortStage?.(stagedId, { generation: stagedGen }).catch(() => {})
      }
      const message = error instanceof Error ? error.message : 'The remote Windows SSIS editor failed.'
      this.emit({
        type: 'winforms.sessionClosed',
        sessionId,
        changed: false,
        cancelled: true,
        dialogResult: 'Error',
        error: message
      })
      throw error
    } finally {
      xmlBytes.fill(0)
      if (this.activeSessions.get(sessionId) === entry) {
        this.activeSessions.delete(sessionId)
      }
    }
  }

  private async openTier2BRemoteApp(
    input: SsisRemoteWinFormsOpenInput,
    provider: ISsisExecutionProvider,
    targetBand: SsisHostTargetBand,
    _targetName: string,
    packageXml: string,
    packagePassword: string | undefined,
    allowUserKey: boolean,
    applyUpdatedXml: (updatedXml: string) => Promise<PackageXmlSaveResult>,
    inFlight: InFlightOpen
  ): Promise<SsisRemoteWinFormsOpenResult> {
    const hostId = extractHostIdFromTargetId(provider.targetId)
    if (!hostId) {
      throw new Error('Tier 2B RDS RemoteApp requires a paired remote Windows Server host.')
    }
    this.assertOpenActive(inFlight)

    const xmlBytes = Buffer.from(packageXml, 'utf8')
    const abortController = inFlight.abortController
    let tempRdp: HardenedTempRdpHandle | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let allocatedSessionId = input.sessionId ?? randomUUID()
    let activeEntry: ActiveTier2Session | undefined
    inFlight.sessionIds.add(allocatedSessionId)
    let closedEmitted = false

    const emitSessionClosedOnce = (payload: {
      readonly changed: boolean
      readonly cancelled: boolean
      readonly dialogResult: string
      readonly error?: string
      readonly message?: string
    }): void => {
      if (closedEmitted) return
      closedEmitted = true
      this.emit({
        type: 'winforms.sessionClosed',
        sessionId: input.sessionId ?? allocatedSessionId,
        ...payload
      })
    }

    try {
      const allocated = await this.deps.registry.createRemoteAppSession(hostId, {
        targetKind: input.targetKind,
        targetBand,
        packageXmlBase64: xmlBytes.toString('base64'),
        ...(packagePassword ? { packagePassword } : {}),
        ...(allowUserKey ? { allowUserKey: true } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.taskRefId ? { taskRefId: input.taskRefId } : {}),
        ...(input.taskName ? { taskName: input.taskName } : {}),
        ...(input.componentId ? { componentId: input.componentId } : {}),
        ...(input.componentName ? { componentName: input.componentName } : {})
      })
      allocatedSessionId = allocated.sessionId
      inFlight.sessionIds.add(allocated.sessionId)
      this.assertOpenActive(inFlight)

      const rdpContent = buildSanitizedRdpFile({
        rdpHost: allocated.rdpHost,
        rdpPort: allocated.rdpPort,
        remoteAppAlias: allocated.remoteAppAlias,
        sessionId: allocated.sessionId
      })
      tempRdp = await writeHardenedTempRdpFile(rdpContent, this.deps.tempRootDir)
      this.pendingRdpCleanups.add(tempRdp.cleanup)
      this.assertOpenActive(inFlight)

      const cleanupRdp = async (): Promise<void> => {
        if (graceTimer) {
          clearTimeout(graceTimer)
          this.graceTimers.delete(graceTimer)
          graceTimer = undefined
        }
        if (tempRdp) {
          this.pendingRdpCleanups.delete(tempRdp.cleanup)
          await tempRdp.cleanup()
        }
      }

      const spec = resolveRdpClientLaunchSpec(tempRdp.filePath, this.platform)
      const spawner = this.deps.spawnRdpClient ?? ((cmd, args) => spawn(cmd, [...args], {
        stdio: 'ignore',
        detached: false,
        windowsHide: false,
        shell: false
      }) as ChildProcess)

      // Start awaiting BEFORE spawning the RDP client so fast connections never race!
      const awaitPromise = this.deps.registry.awaitRemoteAppSession(hostId, allocated.sessionId, {
        signal: abortController.signal
      })
      awaitPromise.catch(() => {})

      let rdpProc: RdpProcessLike
      try {
        rdpProc = spawner(spec.command, spec.args)
      } catch (spawnErr) {
        abortController.abort()
        throw spawnErr
      }
      if (this.isOpenInvalidated(inFlight)) {
        abortController.abort()
        try { rdpProc.kill?.() } catch { /* ignore */ }
        this.assertOpenActive(inFlight)
      }
      activeEntry = {
        sessionId: allocated.sessionId,
        packageId: input.packageId,
        mode: 'rdp-remoteapp',
        abortController,
        cleanupTemp: cleanupRdp,
        rdpProcess: rdpProc
      }
      this.activeSessions.set(allocated.sessionId, activeEntry)
      if (input.sessionId && input.sessionId !== allocated.sessionId) {
        this.activeSessions.set(input.sessionId, activeEntry)
      }
      inFlight.registeredActive = true

      // Bounded 30 s grace timer guarantees `.rdp` file is unlinked even for detached launchers (macOS `open -a`).
      graceTimer = setTimeout(() => {
        void cleanupRdp()
      }, this.rdpGraceUnlinkMs)
      graceTimer.unref?.()
      this.graceTimers.add(graceTimer)

      if (!spec.isDetachedLauncher) {
        rdpProc.once('exit', () => { void cleanupRdp() })
      }

      // H7: On RDP client spawn failure (e.g., ENOENT for missing xfreerdp3 / Windows App), immediately abort the
      // mTLS await, clean up `.rdp`, and reject with an actionable error naming spec.command instead of hanging!
      let rejectSpawnError: ((err: Error) => void) | undefined
      const spawnErrorPromise = new Promise<never>((_resolve, reject) => {
        rejectSpawnError = reject
      })
      // Prevent unhandled rejection if awaitPromise settles before any spawn error occurs.
      spawnErrorPromise.catch(() => {})
      let capturedSpawnError: Error | undefined
      rdpProc.once('error', (rawErr: unknown) => {
        const err = rawErr as NodeJS.ErrnoException | undefined
        const detail = err?.code ? `${err.code}: ${err.message}` : (err?.message ?? 'spawn error')
        capturedSpawnError = new Error(`Failed to launch RDP client '${spec.command}' (${detail}). Install or configure the platform RDP client and retry.`)
        abortController.abort()
        void cleanupRdp()
        rejectSpawnError?.(capturedSpawnError)
      })

      this.emit({
        type: 'winforms.remoteAppLaunched',
        sessionId: input.sessionId ?? allocated.sessionId,
        rdpHost: allocated.rdpHost,
        rdpPort: allocated.rdpPort,
        remoteAppAlias: allocated.remoteAppAlias,
        expiresAtUtc: allocated.expiresAtUtc,
        clientCommand: spec.command
      })

      let outcome
      try {
        outcome = await Promise.race([awaitPromise, spawnErrorPromise])
      } catch (err) {
        awaitPromise.catch(() => {})
        const finalErr = capturedSpawnError ?? (err instanceof Error ? err : new Error(String(err)))
        emitSessionClosedOnce({
          changed: false,
          cancelled: false,
          dialogResult: 'Error',
          error: finalErr.message
        })
        throw finalErr
      }
      this.assertOpenActive(inFlight)
      const { executableCount, outsideChange } = outcome.changed && outcome.updatedXml ? await applyUpdatedXml(outcome.updatedXml) : {}
      const kept = keptOutsideVersion(outsideChange)
      const changed = outcome.changed && !kept

      emitSessionClosedOnce({
        changed,
        cancelled: outcome.cancelled,
        dialogResult: outcome.dialogResult,
        ...(kept ? { message: ssisNotSavedMessage } : {})
      })

      return {
        supported: true,
        sessionId: allocated.sessionId,
        mode: 'rdp-remoteapp',
        targetId: provider.targetId,
        targetLabel: provider.label,
        changed,
        cancelled: outcome.cancelled,
        dialogResult: outcome.dialogResult,
        ...(executableCount !== undefined ? { executableCount } : {}),
        ...(outsideChange ? { outsideChange } : {}),
        ...(kept ? { message: ssisNotSavedMessage } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
        ...(outcome.errors ? { errors: outcome.errors } : {})
      }
    } catch (error) {
      if (tempRdp) {
        this.pendingRdpCleanups.delete(tempRdp.cleanup)
        await tempRdp.cleanup()
      }
      const message = error instanceof Error ? error.message : 'The Windows SSIS editor in the RDS RemoteApp failed.'
      emitSessionClosedOnce({
        changed: false,
        cancelled: true,
        dialogResult: 'Error',
        error: message
      })
      throw error
    } finally {
      xmlBytes.fill(0)
      if (graceTimer) {
        clearTimeout(graceTimer)
        this.graceTimers.delete(graceTimer)
      }
      if (tempRdp) {
        this.pendingRdpCleanups.delete(tempRdp.cleanup)
        await tempRdp.cleanup()
      }
      if (activeEntry && this.activeSessions.get(allocatedSessionId) === activeEntry) {
        this.activeSessions.delete(allocatedSessionId)
      }
      if (activeEntry && input.sessionId && this.activeSessions.get(input.sessionId) === activeEntry) {
        this.activeSessions.delete(input.sessionId)
      }
    }
  }

  async sendInput(input: SsisRemoteWinFormsInputCommand): Promise<SsisRemoteWinFormsInputResult> {
    const active = this.activeSessions.get(input.sessionId)
    if (!active || active.cancelled || active.mode !== 'embedded-stream' || !active.provider?.sendWinFormsInput) {
      return { accepted: false, active: false }
    }
    return active.provider.sendWinFormsInput(input, active.generation !== undefined ? { generation: active.generation } : {})
  }

  async clipboard(input: SsisRemoteWinFormsClipboardInput): Promise<SsisRemoteWinFormsClipboardResult> {
    const active = this.activeSessions.get(input.sessionId)
    if (!active || active.cancelled || active.mode !== 'embedded-stream' || !active.provider?.winFormsClipboard) {
      return { ok: false, active: false, action: input.action }
    }
    return active.provider.winFormsClipboard(input, active.generation !== undefined ? { generation: active.generation } : {})
  }

  async resize(input: SsisRemoteWinFormsResizeInput): Promise<SsisRemoteWinFormsResizeResult> {
    const active = this.activeSessions.get(input.sessionId)
    if (!active || active.cancelled || active.mode !== 'embedded-stream' || !active.provider?.resizeWinForms) {
      return { resized: false, active: false, width: input.width, height: input.height }
    }
    return active.provider.resizeWinForms(input, active.generation !== undefined ? { generation: active.generation } : {})
  }

  async cancel(sessionId: string): Promise<{ readonly cancelled: boolean }> {
    let cancelledInFlight = false
    for (const op of this.inFlightOpens) {
      if (op.sessionIds.has(sessionId)) {
        op.aborted = true
        try { op.abortController.abort() } catch { /* ignore */ }
        cancelledInFlight = true
      }
    }
    const active = this.activeSessions.get(sessionId)
    if (!active) return { cancelled: cancelledInFlight }
    active.cancelled = true
    if (active.mode === 'embedded-stream' && active.provider?.cancel && active.generation !== undefined && active.requestId !== undefined) {
      active.provider.cancel(active.generation, active.requestId, 1)
      return { cancelled: true }
    }
    if (active.mode === 'rdp-remoteapp') {
      active.abortController?.abort()
      try { active.rdpProcess?.kill?.() } catch { /* ignore */ }
      await active.cleanupTemp?.()
      return { cancelled: true }
    }
    return { cancelled: cancelledInFlight }
  }

  /** Cleans up only active Tier 2 sessions belonging to the specified packages, leaving other open solutions untouched. */
  async cleanupForPackages(packageIds: Iterable<string>): Promise<number> {
    const targetIds = new Set(packageIds)
    if (targetIds.size === 0) return 0
    const matched = new Set<ActiveTier2Session>()
    for (const [key, active] of [...this.activeSessions.entries()]) {
      if (targetIds.has(active.packageId)) {
        matched.add(active)
        this.activeSessions.delete(key)
      }
    }
    let abortedInFlight = 0
    for (const op of this.inFlightOpens) {
      if (targetIds.has(op.packageId)) {
        op.aborted = true
        try { op.abortController.abort() } catch { /* ignore */ }
        if (!op.registeredActive) abortedInFlight++
      }
    }
    if (matched.size === 0) return abortedInFlight
    const cleanups: Promise<void>[] = []
    for (const active of matched) {
      active.cancelled = true
      try { active.abortController?.abort() } catch { /* ignore */ }
      try { active.rdpProcess?.kill?.() } catch { /* ignore */ }
      if (active.mode === 'embedded-stream' && active.provider?.cancel && active.generation !== undefined && active.requestId !== undefined) {
        try { active.provider.cancel(active.generation, active.requestId, 4) } catch { /* ignore */ }
      }
      if (active.cleanupTemp) {
        cleanups.push(active.cleanupTemp())
      }
    }
    if (cleanups.length > 0) {
      await Promise.allSettled(cleanups)
    }
    return matched.size + abortedInFlight
  }

  /** Unlinks every remaining `.rdp` temp directory, kills spawned RDP clients, and aborts active or in-flight sessions on reset/`will-quit`. */
  async cleanupAll(): Promise<void> {
    this.cleanupEpoch++
    for (const op of this.inFlightOpens) {
      op.aborted = true
      try { op.abortController.abort() } catch { /* ignore */ }
    }
    for (const timer of this.graceTimers) clearTimeout(timer)
    this.graceTimers.clear()
    const activeEntries = [...new Set(this.activeSessions.values())]
    this.activeSessions.clear()
    for (const active of activeEntries) {
      active.cancelled = true
      try { active.abortController?.abort() } catch { /* ignore */ }
      try { active.rdpProcess?.kill?.() } catch { /* ignore */ }
      if (active.mode === 'embedded-stream' && active.provider?.cancel && active.generation !== undefined && active.requestId !== undefined) {
        try { active.provider.cancel(active.generation, active.requestId, 4) } catch { /* ignore */ }
      }
    }
    const cleanups = [...this.pendingRdpCleanups]
    this.pendingRdpCleanups.clear()
    await Promise.allSettled(cleanups.map(fn => fn()))
  }

  private forwardStreamEvent(raw: unknown, sessionId: string, targetLabel: string, targetName: string): void {
    if (!raw || typeof raw !== 'object') return
    const ev = raw as Record<string, unknown>
    if (ev.type === 'winforms.sessionReady') {
      this.emit({
        type: 'winforms.sessionReady',
        sessionId,
        mode: 'embedded-stream',
        targetLabel,
        targetName,
        width: typeof ev.width === 'number' ? ev.width : 800,
        height: typeof ev.height === 'number' ? ev.height : 600,
        dpi: typeof ev.dpi === 'number' ? ev.dpi : 96,
        dpiScale: typeof ev.dpiScale === 'number' ? ev.dpiScale : 1,
        virtualOriginX: typeof ev.virtualOriginX === 'number' ? ev.virtualOriginX : 0,
        virtualOriginY: typeof ev.virtualOriginY === 'number' ? ev.virtualOriginY : 0,
        hostDesktopVisibleWarning: typeof ev.hostDesktopVisibleWarning === 'string'
          ? ev.hostDesktopVisibleWarning
          : 'The Windows SSIS editor is currently visible on the interactive Windows host desktop.'
      })
    } else if (ev.type === 'winforms.frame') {
      const tiles = parseRawTiles(ev.tiles)
      if (tiles.length === 0) return
      this.emit({
        type: 'winforms.frame',
        sessionId,
        seq: typeof ev.seq === 'number' ? ev.seq : 0,
        fullFrame: Boolean(ev.fullFrame),
        width: typeof ev.width === 'number' ? ev.width : 800,
        height: typeof ev.height === 'number' ? ev.height : 600,
        dpi: typeof ev.dpi === 'number' ? ev.dpi : 96,
        dpiScale: typeof ev.dpiScale === 'number' ? ev.dpiScale : 1,
        virtualOriginX: typeof ev.virtualOriginX === 'number' ? ev.virtualOriginX : 0,
        virtualOriginY: typeof ev.virtualOriginY === 'number' ? ev.virtualOriginY : 0,
        tiles
      })
    } else if (ev.type === 'winforms.desktopLocked') {
      this.emit({
        type: 'winforms.desktopLocked',
        sessionId,
        reason: typeof ev.reason === 'string' ? ev.reason : 'Interactive Windows host desktop became locked.'
      })
    }
  }

  private emit(event: SsisRemoteWinFormsEvent): void {
    try {
      this.deps.onEvent?.(event)
    } catch {
      // Never let listener errors interrupt cleanup or sensitive buffer zeroing.
    }
  }
}
