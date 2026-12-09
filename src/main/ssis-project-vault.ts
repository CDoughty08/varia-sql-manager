import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { SecretStorageState } from '../shared/connections'
import { ssisStudioLimits, type SsisVaultEntryView, type SsisVaultListResult } from '../shared/ssis-studio/contracts.ts'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import type { SecretCipher } from './secret-cipher'
import { canonicalPathHash } from './ssis-workspace-registry'

const vaultFileLimit = 4 * 1024 * 1024
const maxEntries = ssisStudioLimits.maxVaultEntries
export const maxVaultCipherBytes = 8192
const checkLength = 64

const vaultEntrySchema = z.object({
  id: z.uuid(),
  projectKey: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  projectName: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  pathHash: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.uuid(),
  cipher: z.base64().max(Math.ceil(maxVaultCipherBytes / 3) * 4),
  savedAt: z.iso.datetime().max(40)
}).strict()

export const ssisProjectVaultFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(vaultEntrySchema).max(maxEntries)
}).strict()
  .refine(file => new Set(file.entries.map(e => e.id)).size === file.entries.length, 'Duplicate vault entry IDs.')

type VaultFile = z.infer<typeof ssisProjectVaultFileSchema>
type VaultEntry = VaultFile['entries'][number]

export const ssisProjectVaultMessages = {
  invalid: 'The saved SSIS project passwords file was invalid, so the saved passwords were removed. Its original file was preserved.',
  unreadable: 'The saved project password could not be read. Enter the password.',
  notSaved: 'The project password could not be saved.'
} as const

export interface SsisProjectVaultIdentity {
  readonly canonicalProjectPath: string
  readonly projectKey: string
  readonly projectName: string
}

export interface SsisProjectVaultOptions {
  readonly platform?: NodeJS.Platform
  readonly now?: () => Date
}

/**
 * Authenticated SHA-256 inner seal placed inside the encrypted ciphertext over
 * `(canonicalProjectPathHash, projectKey, password, revision)`.
 * Defeats unauthenticated AES-CBC ciphertext splicing and cross-entry swapping on macOS/Linux.
 */
function computeSealCheck(pathHash: string, projectKey: string, password: string, revision: string): string {
  return createHash('sha256')
    .update(JSON.stringify([pathHash, projectKey, password, revision]))
    .digest('hex')
}

function sealSecret(pathHash: string, projectKey: string, password: string, revision: string): string {
  return computeSealCheck(pathHash, projectKey, password, revision) + password
}

function unsealSecret(text: string, pathHash: string, projectKey: string, revision: string): string {
  if (text.length <= checkLength) throw new Error(ssisProjectVaultMessages.unreadable)
  const check = Buffer.from(text.slice(0, checkLength), 'utf8')
  const password = text.slice(checkLength)
  const expected = Buffer.from(computeSealCheck(pathHash, projectKey, password, revision), 'utf8')
  if (!password || check.length !== expected.length || !timingSafeEqual(check, expected)) {
    throw new Error(ssisProjectVaultMessages.unreadable)
  }
  return password
}

/**
 * Remembered SSIS project passwords (`<userData>/ssis-project-passwords.json`, atomic `0600`),
 * mirroring `src/main/saved-passwords.ts` using the shared async `SecretCipher`.
 *
 * Security invariants:
 * - Plaintext passwords never touch disk or reach the renderer.
 * - Ciphertext never reaches the renderer (`list()` exposes metadata only).
 * - Inner SHA-256 `sealCheck` verified with `timingSafeEqual` binds `(pathHash, projectKey, password, revision)`.
 * - Auto-re-encrypts on disk when `cipher.decrypt().reEncrypt === true`.
 * - Unlocked session passwords live strictly in main memory and are scrubbed on unload, close, reload, or quit.
 * - While `SecretCipher` is unavailable (no keyring, `VARIA_TEST_SAFE_STORAGE=none`, or `smokeProfile`'s `lockedCipher`),
 *   the file is neither read nor written so a temporarily unreachable keyring loses nothing.
 */
export class SsisProjectVault {
  private writes: Promise<unknown> = Promise.resolve()
  private secrets: Promise<unknown> = Promise.resolve()
  private readonly sessionPasswords = new Map<string, string>()

  constructor(
    private readonly filePath: string,
    private readonly cipher: SecretCipher,
    private readonly options: SsisProjectVaultOptions = {}
  ) {}

  private get platform(): NodeJS.Platform { return this.options.platform ?? process.platform }

  state(): Promise<SecretStorageState> { return this.cipher.state() }

  private async available(): Promise<boolean> { return (await this.cipher.state()).available }

  private async read(): Promise<{ file: VaultFile; exists: boolean; warning?: string }> {
    const read = await readJsonFile(this.filePath, vaultFileLimit)
    if (read.kind === 'missing') return { file: { version: 1, entries: [] }, exists: false }
    if (read.kind === 'ok') {
      const parsed = ssisProjectVaultFileSchema.safeParse(read.value)
      if (parsed.success) return { file: parsed.data, exists: true }
    }
    await quarantine(this.filePath)
    return { file: { version: 1, entries: [] }, exists: false, warning: ssisProjectVaultMessages.invalid }
  }

  private change<T>(update: (entries: VaultEntry[]) => Promise<{ entries: VaultEntry[]; value: T }> | { entries: VaultEntry[]; value: T }): Promise<{ entries: VaultEntry[]; value: T; warning?: string }> {
    const next = this.writes.then(async () => {
      const { file, exists, warning } = await this.read()
      const before = JSON.stringify(file.entries)
      const { entries, value } = await update(file.entries.slice())
      const after = ssisProjectVaultFileSchema.parse({ version: 1, entries })
      if (JSON.stringify(after.entries) !== before && (exists || after.entries.length > 0)) {
        await writeJsonAtomic(this.filePath, after, vaultFileLimit, 'Too many saved SSIS project passwords.', { mode: 0o600 })
      }
      return { entries: after.entries, value, ...(warning ? { warning } : {}) }
    })
    this.writes = next.catch(() => {})
    return next
  }

  private secret<T>(work: () => Promise<T>): Promise<T> {
    const next = this.secrets.then(work)
    this.secrets = next.catch(() => {})
    return next
  }

  /** Renderer-safe listing: returns metadata only (never ciphertext or plaintext). Never decrypts. */
  async list(): Promise<SsisVaultListResult> {
    const storage = await this.cipher.state()
    if (!storage.available) {
      return { available: false, ...(storage.reason ? { reason: storage.reason } : {}), entries: [] }
    }
    const { entries, warning } = await this.change(list => ({ entries: list, value: undefined }))
    const views: SsisVaultEntryView[] = entries.map(entry => ({
      id: entry.id,
      projectName: entry.projectName,
      projectKey: entry.projectKey,
      savedAt: entry.savedAt
    }))
    return { available: true, entries: views, ...(warning ? { warning } : {}) }
  }

  /** Encrypts and persists `password` bound to `(pathHash, projectKey, revision)`. */
  async set(identity: SsisProjectVaultIdentity, password: string): Promise<string> {
    return this.secret(async () => {
      if (!password || password.length > ssisStudioLimits.maxPasswordChars || !await this.available()) {
        throw new Error(ssisProjectVaultMessages.notSaved)
      }
      const pathHash = canonicalPathHash(identity.canonicalProjectPath, this.platform)
      const revision = randomUUID()
      let encrypted: Buffer
      try {
        encrypted = await this.cipher.encrypt(sealSecret(pathHash, identity.projectKey, password, revision))
      } catch {
        throw new Error(ssisProjectVaultMessages.notSaved)
      }
      if (encrypted.length > maxVaultCipherBytes) throw new Error(ssisProjectVaultMessages.notSaved)

      const now = (this.options.now?.() ?? new Date()).toISOString()
      const projectName = identity.projectName.trim().slice(0, ssisStudioLimits.maxNameChars) || 'SSIS Project'
      const entry: VaultEntry = {
        id: randomUUID(),
        projectKey: identity.projectKey,
        projectName,
        pathHash,
        revision,
        cipher: encrypted.toString('base64'),
        savedAt: now
      }

      await this.change(entries => {
        const others = entries.filter(item => !(item.pathHash === pathHash && item.projectKey === identity.projectKey))
        if (others.length >= maxEntries) throw new Error(ssisProjectVaultMessages.notSaved)
        return { entries: [entry, ...others], value: undefined }
      })
      return entry.id
    })
  }

  /**
   * Decrypts and verifies the saved password for `identity` (main-process only).
   * Returns `undefined` when no matching entry exists or storage is unavailable.
   * Throws `unreadable` if the ciphertext cannot be decrypted or fails SHA-256 inner `sealCheck`.
   * Re-encrypts automatically when `decrypt().reEncrypt === true`.
   */
  async get(identity: Pick<SsisProjectVaultIdentity, 'canonicalProjectPath' | 'projectKey'>): Promise<string | undefined> {
    return this.secret(async () => {
      if (!await this.available()) return undefined
      const pathHash = canonicalPathHash(identity.canonicalProjectPath, this.platform)
      const { value: entry } = await this.change(entries => ({
        entries,
        value: entries.find(item => item.pathHash === pathHash && item.projectKey === identity.projectKey)
      }))
      if (!entry) return undefined

      let decrypted: { text: string; reEncrypt: boolean }
      try {
        decrypted = await this.cipher.decrypt(Buffer.from(entry.cipher, 'base64'))
      } catch {
        throw new Error(ssisProjectVaultMessages.unreadable)
      }

      const password = unsealSecret(decrypted.text, pathHash, entry.projectKey, entry.revision)

      if (decrypted.reEncrypt) {
        try {
          const rotated = await this.cipher.encrypt(decrypted.text)
          if (rotated.length <= maxVaultCipherBytes) {
            const rotatedBase64 = rotated.toString('base64')
            await this.change(entries => ({
              entries: entries.map(item => item.id === entry.id && item.revision === entry.revision ? { ...item, cipher: rotatedBase64 } : item),
              value: undefined
            }))
          }
        } catch { /* Keep the valid existing ciphertext if re-encryption fails. */ }
      }

      return password
    })
  }

  /** Removes a vaulted entry by opaque `entryId`. Returns the removed entry's `(projectKey, pathHash)` if found. */
  async forgetById(entryId: string): Promise<{ readonly projectKey: string; readonly pathHash: string } | undefined> {
    if (!await this.available()) return undefined
    const { value } = await this.change(entries => {
      const target = entries.find(item => item.id === entryId)
      if (!target) return { entries, value: undefined }
      return {
        entries: entries.filter(item => item.id !== entryId),
        value: { projectKey: target.projectKey, pathHash: target.pathHash }
      }
    })
    return value
  }

  /** Removes a vaulted entry matching `(canonicalProjectPath, projectKey)`. Returns true if an entry was removed. */
  async forgetByIdentity(identity: Pick<SsisProjectVaultIdentity, 'canonicalProjectPath' | 'projectKey'>): Promise<boolean> {
    if (!await this.available()) return false
    const pathHash = canonicalPathHash(identity.canonicalProjectPath, this.platform)
    const { value } = await this.change(entries => {
      const next = entries.filter(item => !(item.pathHash === pathHash && item.projectKey === identity.projectKey))
      return { entries: next, value: next.length !== entries.length }
    })
    return value
  }

  /** Removes every vaulted password entry from disk. */
  async clear(): Promise<number> {
    if (!await this.available()) return 0
    const { value } = await this.change(entries => ({ entries: [], value: entries.length }))
    return value
  }

  // ---- Main-memory session password cache (never persisted, never sent to renderer) ----

  rememberSessionPassword(projectId: string, password: string): void {
    this.sessionPasswords.set(projectId, password)
  }

  getSessionPassword(projectId: string): string | undefined {
    return this.sessionPasswords.get(projectId)
  }

  hasSessionPassword(projectId: string): boolean {
    return this.sessionPasswords.has(projectId)
  }

  scrubProjectSession(projectId: string): void {
    this.sessionPasswords.delete(projectId)
  }

  scrubAllSessions(): void {
    this.sessionPasswords.clear()
  }

  /** Iterates active unlocked `(projectId, password)` pairs for re-injection into `SensitiveMethods` frames on backend restart. */
  sessionPasswordEntries(): readonly (readonly [string, string])[] {
    return [...this.sessionPasswords.entries()]
  }
}
