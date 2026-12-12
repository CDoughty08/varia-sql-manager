import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gunzipSync, gzipSync } from 'node:zlib'
import {
  buildSqlPreview,
  queryHistoryClearSchema,
  queryHistoryDeleteSchema,
  queryHistoryEntryIdPattern,
  queryHistoryEntryIdSchema,
  queryHistoryGetSchema,
  queryHistoryIndexEntrySchema,
  queryHistoryLimits,
  queryHistoryListSchema,
  queryHistoryRecordSchema,
  queryHistoryTogglePinSchema,
  redactCredentialDdl,
  type QueryHistoryEntry,
  type QueryHistoryListParams,
  type QueryHistoryListResult,
  type QueryHistoryPersistenceMode,
  type QueryHistoryPersistenceReason,
  type QueryHistoryRecord,
  type QueryHistoryRecordInput,
  type QueryHistoryStatusInfo
} from '../shared/query-history'
import { mapBounded } from './async-pool'
import { quarantine, readRegularFile, writeBytesAtomic } from './json-file'
import type { QueryHistoryKeyStore } from './query-history-key'

const gunzipAsync = promisify(gunzip)

const magic = Buffer.from('VQH1', 'ascii')
const envelopeVersion = 1
const ivBytes = 12
const tagBytes = 16
const headerBytes = magic.length + 1 + ivBytes + tagBytes
const indexAadId = 'index'
const indexFileName = 'index.bin'
const entriesFolderName = 'entries'
const entryFileRegex = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.bin$/i
const tempFileRegex = /^\.varia-[0-9a-f-]{36}\.tmp$/i
const posix = process.platform !== 'win32'
/** Ciphertext file read cap: bounded above compressed payload + envelope overhead. */
const maxEncryptedEntryFileBytes = queryHistoryLimits.maxDecompressedEntryBytes + 65_536
const maxEncryptedIndexFileBytes = queryHistoryLimits.maxDecompressedIndexBytes + 65_536

function aadFor(version: number, aadId: string): Buffer {
  return Buffer.from(`varia-qh:v${version}:${aadId}`, 'utf8')
}

function decryptEnvelopeCompressed(envelope: Buffer, key: Buffer, aadId: string): Buffer {
  if (envelope.length < headerBytes) throw new Error('Corrupt query history envelope.')
  if (!envelope.subarray(0, magic.length).equals(magic)) throw new Error('Invalid query history header.')
  const version = envelope[magic.length]!
  if (version !== envelopeVersion) throw new Error('Unsupported query history version.')
  const ivStart = magic.length + 1
  const tagStart = ivStart + ivBytes
  const bodyStart = tagStart + tagBytes
  const iv = envelope.subarray(ivStart, tagStart)
  const tag = envelope.subarray(tagStart, bodyStart)
  const ciphertext = envelope.subarray(bodyStart)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aadFor(version, aadId))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/**
 * Compresses UTF-8 plaintext with gzip and encrypts it with AES-256-GCM under a fresh 12-byte random IV,
 * binding `(version, aadId)` as additional authenticated data.
 */
export function sealHistoryEnvelope(plaintext: Buffer, key: Buffer, aadId: string): Buffer {
  const compressed = gzipSync(plaintext, { level: 6 })
  const iv = randomBytes(ivBytes)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aadFor(envelopeVersion, aadId))
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
  const tag = cipher.getAuthTag()
  const versionBuf = Buffer.from([envelopeVersion])
  return Buffer.concat([magic, versionBuf, iv, tag, ciphertext])
}

/**
 * Verifies the envelope header and AES-256-GCM authentication tag with AAD `(version, aadId)`,
 * then decompresses synchronously with a strict `maxOutputLength` cap against decompression bombs.
 */
export function openHistoryEnvelope(envelope: Buffer, key: Buffer, aadId: string, maxOutputLength: number): Buffer {
  const compressed = decryptEnvelopeCompressed(envelope, key, aadId)
  return gunzipSync(compressed, { maxOutputLength })
}

/**
 * Async variant for non-blocking full-text search across entry payloads.
 */
export async function openHistoryEnvelopeAsync(envelope: Buffer, key: Buffer, aadId: string, maxOutputLength: number): Promise<Buffer> {
  const compressed = decryptEnvelopeCompressed(envelope, key, aadId)
  return await gunzipAsync(compressed, { maxOutputLength }) as Buffer
}

async function assertRealDirectory(dirPath: string): Promise<void> {
  let info
  try {
    info = await lstat(dirPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('Could not access query history storage.')
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Query history storage location is not a regular directory.')
  }
}

async function readRegularFileVerified(filePath: string, limit: number): Promise<Buffer | undefined> {
  let info
  try {
    info = await lstat(filePath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Could not read query history storage.')
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Query history file is not a regular file.')
  }
  try {
    return await readRegularFile(filePath, limit, { followLinks: false, expect: { dev: info.dev, ino: info.ino } })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Could not read query history storage.')
  }
}

export interface QueryHistoryStoreLimits {
  readonly maxEntries: number
  readonly maxPayloadBytes: number
}

export interface QueryHistoryStoreOptions {
  readonly now?: () => number
  readonly pathsRefused?: boolean
  readonly maxEntries?: number
  readonly maxPayloadBytes?: number
  /** Smaller caps for unit tests without relaxing production `configure()` bounds. */
  readonly testCaps?: { readonly maxEntries?: number; readonly maxPayloadBytes?: number }
}

/**
 * Main-process encrypted per-entry file store for Local Query Execution History.
 *
 * - Encrypted metadata index at `<dir>/index.bin` (AES-256-GCM + gzip, AAD `(1, 'index')`): zero plaintext SQL or previews touch disk.
 * - One gzip + AES-256-GCM payload file per entry at `<dir>/entries/<entryId>.bin` (`0o700` dirs / `0o600` files on POSIX, atomic writes, AAD `(1, entryId)`).
 * - Verifies directories and files via `lstat` + `{ dev, ino }` expectation to refuse symlinks/junctions on all platforms.
 * - When OS disk encryption is unavailable or `pathsRefused` is set, runs strictly in memory (zero files/folders written to disk)
 *   and reports `persistenceMode: 'memory-only'`.
 */
export class QueryHistoryStore {
  private queue: Promise<void> = Promise.resolve()
  private initialized = false
  private preparedDirs = false
  private key: Buffer | undefined
  private persistenceMode: QueryHistoryPersistenceMode = 'memory-only'
  private persistenceReason: QueryHistoryPersistenceReason | undefined
  /** Decrypted metadata index, kept sorted newest-first (`executedAt` desc). */
  private entries: QueryHistoryEntry[] = []
  /** Used ONLY in memory-only mode when disk encryption is unavailable or refused. */
  private readonly memoryPayloads = new Map<string, string>()
  private maxEntries: number
  private maxPayloadBytes: number
  private readonly now: () => number
  private readonly pathsRefused: boolean
  /** Generation counter so newer full-text searches supersede in-flight scans immediately. */
  private searchSeq = 0

  constructor(
    private readonly dir: string,
    private readonly keyStore: Pick<QueryHistoryKeyStore, 'key'>,
    options: QueryHistoryStoreOptions = {}
  ) {
    this.now = options.now ?? (() => Date.now())
    this.pathsRefused = options.pathsRefused === true
    this.maxEntries = options.testCaps?.maxEntries !== undefined
      ? Math.max(1, Math.floor(options.testCaps.maxEntries))
      : clampEntries(options.maxEntries ?? queryHistoryLimits.defaultEntries)
    this.maxPayloadBytes = options.testCaps?.maxPayloadBytes !== undefined
      ? Math.max(1, Math.floor(options.testCaps.maxPayloadBytes))
      : clampPayloadBytes(options.maxPayloadBytes ?? queryHistoryLimits.defaultPayloadMiB * 1024 * 1024)
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private indexPath(): string { return join(this.dir, indexFileName) }
  private entriesDir(): string { return join(this.dir, entriesFolderName) }
  private entryPath(entryId: string): string {
    if (!queryHistoryEntryIdPattern.test(entryId)) throw new Error('Invalid query history entry id.')
    return join(this.entriesDir(), `${entryId}.bin`)
  }

  private async ensureDirs(): Promise<void> {
    if (this.preparedDirs) {
      await assertRealDirectory(this.dir)
      await assertRealDirectory(this.entriesDir())
      return
    }
    try {
      await assertRealDirectory(this.dir)
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await assertRealDirectory(this.dir)
      if (posix) await chmod(this.dir, 0o700)
      await assertRealDirectory(this.entriesDir())
      await mkdir(this.entriesDir(), { recursive: true, mode: 0o700 })
      await assertRealDirectory(this.entriesDir())
      if (posix) await chmod(this.entriesDir(), 0o700)
      this.preparedDirs = true
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Query history')) throw error
      throw new Error('Could not prepare query history storage.')
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    if (this.pathsRefused) {
      this.persistenceMode = 'memory-only'
      this.persistenceReason = 'profile-refused'
      return
    }
    const result = await this.keyStore.key()
    if (result.kind !== 'key') {
      this.persistenceMode = 'memory-only'
      this.persistenceReason = result.reason
      return
    }
    this.key = result.key
    this.persistenceMode = 'encrypted'
    this.persistenceReason = undefined
    if (result.reset) {
      await this.purgeDiskStore()
      this.entries = []
      return
    }
    await this.loadIndexFromDisk()
  }

  private async purgeDiskStore(): Promise<void> {
    await rm(this.indexPath(), { force: true }).catch(() => {})
    try {
      await assertRealDirectory(this.entriesDir())
      const names = await readdir(this.entriesDir())
      await mapBounded(names, 16, name => rm(join(this.entriesDir(), name), { force: true }).catch(() => {}))
    } catch { /* Folder may not exist yet or is unsafe. */ }
  }

  private async loadIndexFromDisk(): Promise<void> {
    if (!this.key) return
    try {
      await assertRealDirectory(this.dir)
      await assertRealDirectory(this.entriesDir())
    } catch {
      this.entries = []
      return
    }
    let raw: Buffer | undefined
    try {
      raw = await readRegularFileVerified(this.indexPath(), maxEncryptedIndexFileBytes)
    } catch {
      // Unreadable or non-regular index file: preserve existing blobs and never delete orphans.
      this.entries = []
      return
    }
    if (raw === undefined) {
      this.entries = []
      const hasQuarantined = await readdir(this.dir)
        .then(names => names.some(name => name.startsWith(`${indexFileName}.invalid-`)))
        .catch(() => false)
      if (!hasQuarantined) await this.cleanupOrphanFiles()
      return
    }
    if (raw.length > maxEncryptedIndexFileBytes) {
      await quarantine(this.indexPath()).catch(() => {})
      this.entries = []
      return
    }
    let parsedJson: unknown
    try {
      const plain = openHistoryEnvelope(raw, this.key, indexAadId, queryHistoryLimits.maxDecompressedIndexBytes)
      parsedJson = JSON.parse(plain.toString('utf8'))
    } catch {
      // Corrupt or tampered index: quarantine and NEVER run cleanupOrphanFiles() so entry blobs are preserved.
      await quarantine(this.indexPath()).catch(() => {})
      this.entries = []
      return
    }

    // Salvage valid entries individually if schema partially fails (e.g. a single malformed record).
    if (
      typeof parsedJson !== 'object' || parsedJson === null
      || (parsedJson as { version?: unknown }).version !== 1
      || !Array.isArray((parsedJson as { entries?: unknown }).entries)
    ) {
      await quarantine(this.indexPath()).catch(() => {})
      this.entries = []
      return
    }
    const rawEntries = (parsedJson as { entries: unknown[] }).entries
    const salvaged: QueryHistoryEntry[] = []
    let hadInvalid = false
    const seenIds = new Set<string>()
    for (const item of rawEntries) {
      const checked = queryHistoryIndexEntrySchema.safeParse(item)
      if (checked.success && !seenIds.has(checked.data.id) && salvaged.length < queryHistoryLimits.maxEntries) {
        seenIds.add(checked.data.id)
        salvaged.push(checked.data)
      } else {
        hadInvalid = true
      }
    }
    this.entries = salvaged.sort((a, b) => b.executedAt - a.executedAt || b.id.localeCompare(a.id))
    if (hadInvalid) {
      await quarantine(this.indexPath()).catch(() => {})
      if (this.entries.length > 0) {
        await this.persistIndex().catch(() => {})
      }
      // Preserve entry blobs when index required salvage rather than sweeping orphans blindly.
      return
    }
    await this.cleanupOrphanFiles()
  }

  private async cleanupOrphanFiles(): Promise<void> {
    if (this.persistenceMode !== 'encrypted') return
    try {
      await assertRealDirectory(this.dir)
      const rootNames = await readdir(this.dir)
      const rootTemps = rootNames.filter(name => tempFileRegex.test(name))
      if (rootTemps.length) {
        await mapBounded(rootTemps, 16, name => rm(join(this.dir, name), { force: true }).catch(() => {}))
      }
    } catch { /* Root dir may not exist yet. */ }

    let names: string[]
    try {
      await assertRealDirectory(this.entriesDir())
      names = await readdir(this.entriesDir())
    } catch {
      return
    }
    const liveIds = new Set(this.entries.map(entry => entry.id))
    const orphans = names.filter(name => {
      const match = entryFileRegex.exec(name)
      if (match) return !liveIds.has(match[1]!.toLowerCase()) || name !== `${match[1]!.toLowerCase()}.bin`
      return tempFileRegex.test(name)
    })
    if (orphans.length) {
      await mapBounded(orphans, 16, name => rm(join(this.entriesDir(), name), { force: true }).catch(() => {}))
    }
  }

  private async persistIndex(): Promise<void> {
    if (this.persistenceMode !== 'encrypted' || !this.key) return
    await this.ensureDirs()
    try {
      const payload = Buffer.from(JSON.stringify({ version: 1, entries: this.entries }), 'utf8')
      const envelope = sealHistoryEnvelope(payload, this.key, indexAadId)
      await writeBytesAtomic(this.indexPath(), envelope, { mode: 0o600 })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Query history')) throw error
      throw new Error('Could not write query history.')
    }
  }

  private async writeEntryPayload(entryId: string, sqlText: string): Promise<void> {
    if (this.persistenceMode !== 'encrypted' || !this.key) {
      this.memoryPayloads.set(entryId, sqlText)
      return
    }
    await this.ensureDirs()
    try {
      const envelope = sealHistoryEnvelope(Buffer.from(sqlText, 'utf8'), this.key, entryId)
      await writeBytesAtomic(this.entryPath(entryId), envelope, { mode: 0o600 })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Query history')) throw error
      throw new Error('Could not write query history.')
    }
  }

  private async readEntryPayloadWith(
    entryId: string,
    mode: QueryHistoryPersistenceMode,
    key: Buffer | undefined,
    useAsyncGunzip: boolean
  ): Promise<string | null> {
    if (mode !== 'encrypted' || !key) {
      return this.memoryPayloads.get(entryId) ?? null
    }
    let raw: Buffer | undefined
    try {
      await assertRealDirectory(this.entriesDir())
      raw = await readRegularFileVerified(this.entryPath(entryId), maxEncryptedEntryFileBytes)
    } catch {
      return null
    }
    if (!raw || raw.length > maxEncryptedEntryFileBytes) return null
    try {
      const plain = useAsyncGunzip
        ? await openHistoryEnvelopeAsync(raw, key, entryId, queryHistoryLimits.maxDecompressedEntryBytes)
        : openHistoryEnvelope(raw, key, entryId, queryHistoryLimits.maxDecompressedEntryBytes)
      return plain.toString('utf8')
    } catch {
      return null
    }
  }

  private async deleteEntryPayload(entryId: string): Promise<void> {
    this.memoryPayloads.delete(entryId)
    if (this.persistenceMode !== 'encrypted') return
    try {
      await assertRealDirectory(this.entriesDir())
      await rm(this.entryPath(entryId), { force: true })
    } catch { /* Ignore cleanup failure or unsafe directory. */ }
  }

  private computePinnedUsage(): { readonly pinnedCount: number; readonly pinnedBytes: number } {
    let pinnedCount = 0
    let pinnedBytes = 0
    for (const entry of this.entries) {
      if (entry.pinned) {
        pinnedCount++
        pinnedBytes += entry.payloadBytes
      }
    }
    return { pinnedCount, pinnedBytes }
  }

  private totalPayloadBytes(list: readonly QueryHistoryEntry[] = this.entries): number {
    let total = 0
    for (const entry of list) total += entry.payloadBytes
    return total
  }

  private buildStatus(): QueryHistoryStatusInfo {
    let pinnedCount = 0
    let pinnedBytes = 0
    let totalPayloadBytes = 0
    for (const entry of this.entries) {
      totalPayloadBytes += entry.payloadBytes
      if (entry.pinned) {
        pinnedCount++
        pinnedBytes += entry.payloadBytes
      }
    }
    const pinnedBudgetFull = pinnedCount >= this.maxEntries || pinnedBytes >= this.maxPayloadBytes
    return {
      persistenceMode: this.persistenceMode,
      ...this.persistenceReason ? { persistenceReason: this.persistenceReason } : {},
      entryCount: this.entries.length,
      pinnedCount,
      totalPayloadBytes,
      maxEntries: this.maxEntries,
      maxPayloadBytes: this.maxPayloadBytes,
      ...pinnedBudgetFull ? { pinnedBudgetFull: true } : {}
    }
  }

  /**
   * Computes which oldest unpinned entries to evict from `nextEntries` so both `maxEntries` and `maxPayloadBytes` hold.
   * Does not touch disk so callers can persist `index.bin` before deleting evicted blobs (L1).
   */
  private planRetention(nextEntries: QueryHistoryEntry[]): string[] {
    const evicted: string[] = []
    let totalBytes = this.totalPayloadBytes(nextEntries)
    while (nextEntries.length > this.maxEntries || totalBytes > this.maxPayloadBytes) {
      let oldestIndex = -1
      for (let i = nextEntries.length - 1; i >= 0; i--) {
        if (!nextEntries[i]!.pinned) {
          oldestIndex = i
          break
        }
      }
      if (oldestIndex < 0) break
      const [removed] = nextEntries.splice(oldestIndex, 1)
      totalBytes -= removed!.payloadBytes
      evicted.push(removed!.id)
    }
    return evicted
  }

  /**
   * Updates retention caps. Does NOT eagerly initialize the key store when history has not been initialized yet (C2),
   * avoiding macOS Keychain prompts and `query-history-key.json` creation when history is disabled.
   */
  configure(limits: Partial<QueryHistoryStoreLimits>): Promise<QueryHistoryStatusInfo> {
    return this.serial(async () => {
      if (limits.maxEntries !== undefined) this.maxEntries = clampEntries(limits.maxEntries)
      if (limits.maxPayloadBytes !== undefined) this.maxPayloadBytes = clampPayloadBytes(limits.maxPayloadBytes)
      if (!this.initialized) return this.buildStatus()
      const prevEntries = [...this.entries]
      const nextEntries = [...this.entries]
      const evicted = this.planRetention(nextEntries)
      if (evicted.length) {
        this.entries = nextEntries
        try {
          await this.persistIndex()
        } catch (error) {
          this.entries = prevEntries
          throw error
        }
        await mapBounded(evicted, 16, id => this.deleteEntryPayload(id))
      }
      return this.buildStatus()
    })
  }

  status(): Promise<QueryHistoryStatusInfo> {
    return this.serial(async () => {
      await this.ensureInitialized()
      return this.buildStatus()
    })
  }

  record(rawInput: QueryHistoryRecordInput): Promise<QueryHistoryEntry | null> {
    return this.serial(async () => {
      const input = queryHistoryRecordSchema.parse(rawInput)
      if (!input.sqlText.trim()) return null
      await this.ensureInitialized()

      const { sqlText, redacted } = redactCredentialDdl(input.sqlText, input.dialect)
      const payloadBytes = Buffer.byteLength(sqlText, 'utf8')
      if (payloadBytes > queryHistoryLimits.maxDecompressedEntryBytes) {
        throw new Error('The SQL text exceeds the query history payload limit.')
      }

      // L2: Check pinned budget saturation BEFORE writing a new `.bin` file so no orphan file is ever created.
      const { pinnedCount, pinnedBytes } = this.computePinnedUsage()
      if (pinnedCount + 1 > this.maxEntries || pinnedBytes + payloadBytes > this.maxPayloadBytes) {
        return null
      }

      const id = randomUUID().toLowerCase()
      const executedAt = input.executedAt ?? this.now()
      const candidate: QueryHistoryEntry = {
        id,
        executedAt,
        dialect: input.dialect,
        server: input.server.trim().slice(0, queryHistoryLimits.serverChars) || input.server.slice(0, queryHistoryLimits.serverChars),
        ...input.database ? { database: input.database.slice(0, queryHistoryLimits.databaseChars) } : {},
        ...input.environment ? { environment: input.environment.slice(0, queryHistoryLimits.environmentChars) } : {},
        status: input.status,
        durationMs: Math.max(0, Math.round(input.durationMs)),
        ...input.rowCount !== undefined ? { rowCount: input.rowCount } : {},
        ...input.bytesProcessed !== undefined ? { bytesProcessed: input.bytesProcessed } : {},
        ...input.errorSummary ? { errorSummary: input.errorSummary.slice(0, queryHistoryLimits.errorSummaryChars) } : {},
        preview: buildSqlPreview(sqlText),
        charCount: sqlText.length,
        payloadBytes,
        pinned: false,
        redacted
      }
      // C1: Validate entry strictly against the persisted index schema before touching disk.
      const entry = queryHistoryIndexEntrySchema.parse(candidate)

      await this.writeEntryPayload(id, sqlText)
      const prevEntries = [...this.entries]
      const nextEntries = [entry, ...this.entries].sort((a, b) => b.executedAt - a.executedAt || b.id.localeCompare(a.id))
      const evicted = this.planRetention(nextEntries)
      this.entries = nextEntries
      try {
        // L1: Persist index.bin BEFORE deleting evicted blobs; roll back on failure.
        await this.persistIndex()
      } catch (error) {
        this.entries = prevEntries
        await this.deleteEntryPayload(id)
        throw error
      }
      if (evicted.length) {
        await mapBounded(evicted, 16, evictedId => this.deleteEntryPayload(evictedId))
      }
      return this.entries.find(item => item.id === id) ?? null
    })
  }

  async list(rawParams?: QueryHistoryListParams): Promise<QueryHistoryListResult> {
    const params = queryHistoryListSchema.parse(rawParams) ?? {}
    // Snapshot metadata under serial lock, then release before any disk full-text search (H5).
    const snapshot = await this.serial(async () => {
      await this.ensureInitialized()
      return {
        entries: [...this.entries],
        mode: this.persistenceMode,
        key: this.key,
        status: this.buildStatus()
      }
    })

    const servers = [...new Set(snapshot.entries.map(entry => entry.server))].sort((a, b) => a.localeCompare(b))
    const environments = [...new Set(snapshot.entries.flatMap(entry => entry.environment ? [entry.environment] : []))].sort((a, b) => a.localeCompare(b))

    let filtered = snapshot.entries.filter(entry => {
      if (params.dialect && entry.dialect !== params.dialect) return false
      if (params.server && entry.server !== params.server) return false
      if (params.environment && entry.environment !== params.environment) return false
      if (params.status && entry.status !== params.status) return false
      if (params.pinnedOnly && !entry.pinned) return false
      return true
    })

    const needle = params.search?.trim().toLowerCase()
    if (needle) {
      const matched = new Set<string>()
      const needPayloadScan: QueryHistoryEntry[] = []
      for (const entry of filtered) {
        const metaHit = entry.server.toLowerCase().includes(needle)
          || (entry.database?.toLowerCase().includes(needle) ?? false)
          || (entry.environment?.toLowerCase().includes(needle) ?? false)
          || entry.preview.toLowerCase().includes(needle)
          || (entry.errorSummary?.toLowerCase().includes(needle) ?? false)
        if (metaHit) matched.add(entry.id)
        else if (entry.charCount > entry.preview.length) needPayloadScan.push(entry)
      }
      // H5: Non-blocking async per-entry full-text search outside the serial write queue, with superseding generation counter.
      if (needPayloadScan.length) {
        const mySearch = ++this.searchSeq
        const chunkSize = 8
        for (let offset = 0; offset < needPayloadScan.length; offset += chunkSize) {
          if (this.searchSeq !== mySearch) break
          const chunk = needPayloadScan.slice(offset, offset + chunkSize)
          await mapBounded(chunk, 4, async entry => {
            if (this.searchSeq !== mySearch) return
            const sql = await this.readEntryPayloadWith(entry.id, snapshot.mode, snapshot.key, true).catch(() => null)
            if (this.searchSeq !== mySearch) return
            if (sql && sql.toLowerCase().includes(needle)) matched.add(entry.id)
          })
        }
      }
      filtered = filtered.filter(entry => matched.has(entry.id))
    }

    const total = filtered.length
    const offset = params.offset ?? 0
    const limit = params.limit ?? queryHistoryLimits.maxListLimit
    const slice = filtered.slice(offset, offset + limit)
    return {
      entries: slice,
      total,
      servers,
      environments,
      status: snapshot.status
    }
  }

  get(rawId: string | { readonly entryId: string }): Promise<QueryHistoryRecord | null> {
    return this.serial(async () => {
      const entryId = typeof rawId === 'string' ? queryHistoryEntryIdSchema.parse(rawId) : queryHistoryGetSchema.parse(rawId).entryId
      await this.ensureInitialized()
      const entry = this.entries.find(item => item.id === entryId)
      if (!entry) return null
      const sqlText = await this.readEntryPayloadWith(entryId, this.persistenceMode, this.key, false)
      if (sqlText === null) return null
      return { ...entry, sqlText }
    })
  }

  togglePin(rawInput: { readonly entryId: string; readonly pinned?: boolean }): Promise<QueryHistoryEntry | null> {
    return this.serial(async () => {
      const { entryId, pinned } = queryHistoryTogglePinSchema.parse(rawInput)
      await this.ensureInitialized()
      const index = this.entries.findIndex(item => item.id === entryId)
      if (index < 0) return null
      const prevEntries = [...this.entries]
      const nextEntries = [...this.entries]
      const current = nextEntries[index]!
      const next: QueryHistoryEntry = { ...current, pinned: pinned ?? !current.pinned }
      nextEntries[index] = next
      const evicted = !next.pinned ? this.planRetention(nextEntries) : []
      this.entries = nextEntries
      try {
        await this.persistIndex()
      } catch (error) {
        this.entries = prevEntries
        throw error
      }
      if (evicted.length) {
        await mapBounded(evicted, 16, evictedId => this.deleteEntryPayload(evictedId))
      }
      return this.entries.find(item => item.id === entryId) ?? next
    })
  }

  delete(rawId: string | { readonly entryId: string }): Promise<boolean> {
    return this.serial(async () => {
      const entryId = typeof rawId === 'string' ? queryHistoryEntryIdSchema.parse(rawId) : queryHistoryDeleteSchema.parse(rawId).entryId
      await this.ensureInitialized()
      const index = this.entries.findIndex(item => item.id === entryId)
      if (index < 0) return false
      const prevEntries = [...this.entries]
      const nextEntries = [...this.entries]
      nextEntries.splice(index, 1)
      this.entries = nextEntries
      try {
        await this.persistIndex()
      } catch (error) {
        this.entries = prevEntries
        throw error
      }
      await this.deleteEntryPayload(entryId)
      return true
    })
  }

  clear(rawOptions?: { readonly keepPinned?: boolean }): Promise<{ readonly deleted: number }> {
    return this.serial(async () => {
      const options = queryHistoryClearSchema.parse(rawOptions) ?? {}
      await this.ensureInitialized()
      const prevEntries = [...this.entries]
      const toRemove = options.keepPinned ? this.entries.filter(entry => !entry.pinned) : [...this.entries]
      const remaining = options.keepPinned ? this.entries.filter(entry => entry.pinned) : []
      this.entries = remaining
      try {
        await this.persistIndex()
      } catch (error) {
        this.entries = prevEntries
        throw error
      }
      await mapBounded(toRemove, 16, entry => this.deleteEntryPayload(entry.id))
      await this.cleanupOrphanFiles()
      return { deleted: toRemove.length }
    })
  }
}

function clampEntries(value: number): number {
  const safe = Number.isFinite(value) ? Math.floor(value) : queryHistoryLimits.defaultEntries
  return Math.max(queryHistoryLimits.minEntries, Math.min(queryHistoryLimits.maxEntries, safe))
}

function clampPayloadBytes(value: number): number {
  const minBytes = queryHistoryLimits.minPayloadMiB * 1024 * 1024
  const maxBytes = queryHistoryLimits.maxPayloadMiB * 1024 * 1024
  const safe = Number.isFinite(value) ? Math.floor(value) : queryHistoryLimits.defaultPayloadMiB * 1024 * 1024
  return Math.max(minBytes, Math.min(maxBytes, safe))
}
