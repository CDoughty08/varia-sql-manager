import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { appendFile, chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib'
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
  type QueryHistoryClearResult,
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
const gzipAsync = promisify(gzip)

const magic = Buffer.from('VQH1', 'ascii')
const envelopeVersion = 1
const ivBytes = 12
const tagBytes = 16
const headerBytes = magic.length + 1 + ivBytes + tagBytes
const indexAadId = 'index'
const journalAadId = 'journal'
const indexFileName = 'index.bin'
const journalFileName = 'journal.bin'
const entriesFolderName = 'entries'
const entryFileRegex = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.bin$/i
const tempFileRegex = /^\.varia-[0-9a-f-]{36}\.tmp$/i
const posix = process.platform !== 'win32'
/** Compact the encrypted append-only journal into `index.bin` after this many delta frames. */
const journalCompactThreshold = 128
const maxJournalEvictedIds = 64
const maxJournalFrameBytes = 65_536
const retryableFsCodes = new Set(['EPERM', 'EACCES', 'EBUSY'])

async function removeFileWithRetry(filePath: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rm(filePath, { force: true })
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !retryableFsCodes.has(code) || attempt === 2) return false
      await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)))
    }
  }
  return false
}
/** Bounded in-memory LRU cache of lower-cased SQL payloads for fast repeated searches (24 MiB UTF-16 budget). */
const maxSearchCacheBytes = 24 * 1024 * 1024
const maxSingleSearchCacheBytes = 6 * 1024 * 1024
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

function encryptCompressedEnvelope(compressed: Buffer, key: Buffer, aadId: string): Buffer {
  const iv = randomBytes(ivBytes)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aadFor(envelopeVersion, aadId))
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
  const tag = cipher.getAuthTag()
  const versionBuf = Buffer.from([envelopeVersion])
  return Buffer.concat([magic, versionBuf, iv, tag, ciphertext])
}

/**
 * Compresses UTF-8 plaintext with gzip and encrypts it with AES-256-GCM under a fresh 12-byte random IV,
 * binding `(version, aadId)` as additional authenticated data.
 */
export function sealHistoryEnvelope(plaintext: Buffer, key: Buffer, aadId: string): Buffer {
  const compressed = gzipSync(plaintext, { level: 6 })
  return encryptCompressedEnvelope(compressed, key, aadId)
}

/**
 * Async variant keeping gzip compression off the main-process event loop on the libuv worker pool.
 */
export async function sealHistoryEnvelopeAsync(plaintext: Buffer, key: Buffer, aadId: string): Promise<Buffer> {
  const compressed = await gzipAsync(plaintext, { level: 6 }) as Buffer
  return encryptCompressedEnvelope(compressed, key, aadId)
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
  for (let attempt = 0; attempt < 3; attempt++) {
    let info
    try {
      info = await lstat(filePath, { bigint: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      if (code && retryableFsCodes.has(code) && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)))
        continue
      }
      throw new Error('Could not read query history storage.')
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Query history file is not a regular file.')
    }
    try {
      const bytes = await readRegularFile(filePath, limit, { followLinks: false, expect: { dev: info.dev, ino: info.ino } })
      if (bytes === undefined) {
        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)))
          continue
        }
        throw new Error('Could not read query history storage.')
      }
      return bytes
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      if (code && retryableFsCodes.has(code) && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)))
        continue
      }
      throw new Error('Could not read query history storage.')
    }
  }
  throw new Error('Could not read query history storage.')
}

async function assertRegularFileOrMissing(filePath: string): Promise<boolean> {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new Error('Could not access query history storage.')
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Query history file is not a regular file.')
  }
  return true
}

export interface QueryHistoryStoreLimits {
  readonly enabled: boolean
  readonly maxEntries: number
  readonly maxPayloadBytes: number
}

export interface QueryHistoryStoreOptions {
  readonly now?: () => number
  readonly pathsRefused?: boolean
  readonly enabled?: boolean
  readonly maxEntries?: number
  readonly maxPayloadBytes?: number
  /** Smaller caps for unit tests without relaxing production `configure()` bounds. */
  readonly testCaps?: { readonly maxEntries?: number; readonly maxPayloadBytes?: number }
}

type JournalOp =
  | { readonly op: 'put'; readonly epoch: number; readonly entry: QueryHistoryEntry; readonly evicted?: readonly string[] }
  | { readonly op: 'pin'; readonly epoch: number; readonly id: string; readonly pinned: boolean; readonly evicted?: readonly string[] }
  | { readonly op: 'del'; readonly epoch: number; readonly id: string }

type DiskLoadResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'read-failed'; readonly error: Error; readonly pathViolation: boolean }

type InitMode = 'read' | 'record' | 'mutate' | 'clear'

interface ProbedUninitializedStatus {
  readonly status: QueryHistoryStatusInfo
  readonly storageInaccessible: boolean
}

function compareEntriesDesc(a: QueryHistoryEntry, b: QueryHistoryEntry): number {
  return b.executedAt - a.executedAt || b.id.localeCompare(a.id)
}

function insertEntryDesc(entries: QueryHistoryEntry[], entry: QueryHistoryEntry): void {
  if (entries.length === 0 || compareEntriesDesc(entry, entries[0]!) <= 0) {
    entries.unshift(entry)
    return
  }
  let lo = 1
  let hi = entries.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareEntriesDesc(entry, entries[mid]!) <= 0) hi = mid
    else lo = mid + 1
  }
  entries.splice(lo, 0, entry)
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
  private indexWritten = false
  private indexEpoch = 0
  private journalFrames = 0
  private journalPendingRemoval = false
  private key: Buffer | undefined
  private persistenceMode: QueryHistoryPersistenceMode = 'memory-only'
  private persistenceReason: QueryHistoryPersistenceReason | undefined
  /** Decrypted metadata index, kept sorted newest-first (`executedAt` desc). */
  private entries: QueryHistoryEntry[] = []
  /** Used ONLY in memory-only mode when disk encryption is unavailable or refused. */
  private readonly memoryPayloads = new Map<string, string>()
  /** Bounded in-memory LRU cache of lower-cased SQL payloads for fast full-text search. */
  private readonly searchTextCache = new Map<string, { readonly lower: string; readonly bytes: number }>()
  private searchCacheBytes = 0
  private recordingEnabled: boolean
  private maxEntries: number
  private maxPayloadBytes: number
  private readonly now: () => number
  private readonly pathsRefused: boolean
  /** Generation counter so newer full-text searches supersede in-flight scans immediately. */
  private searchSeq = 0

  constructor(
    private readonly dir: string,
    private readonly keyStore: Pick<QueryHistoryKeyStore, 'key'> & Partial<Pick<QueryHistoryKeyStore, 'probe'>>,
    options: QueryHistoryStoreOptions = {}
  ) {
    this.now = options.now ?? (() => Date.now())
    this.pathsRefused = options.pathsRefused === true
    this.recordingEnabled = options.enabled ?? true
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
  private journalPath(): string { return join(this.dir, journalFileName) }
  private entriesDir(): string { return join(this.dir, entriesFolderName) }
  private entryPath(entryId: string): string {
    if (!queryHistoryEntryIdPattern.test(entryId)) throw new Error('Invalid query history entry id.')
    return join(this.entriesDir(), `${entryId}.bin`)
  }

  private cacheSearchText(entryId: string, sqlText: string): string {
    const lower = sqlText.toLowerCase()
    const bytes = lower.length * 2
    if (bytes > maxSingleSearchCacheBytes) return lower
    const existing = this.searchTextCache.get(entryId)
    if (existing) {
      this.searchCacheBytes -= existing.bytes
      this.searchTextCache.delete(entryId)
    }
    while (this.searchCacheBytes + bytes > maxSearchCacheBytes && this.searchTextCache.size > 0) {
      const oldestKey = this.searchTextCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.searchTextCache.get(oldestKey)
      this.searchTextCache.delete(oldestKey)
      if (oldest) this.searchCacheBytes -= oldest.bytes
    }
    this.searchTextCache.set(entryId, { lower, bytes })
    this.searchCacheBytes += bytes
    return lower
  }

  private getCachedSearchText(entryId: string): string | undefined {
    const hit = this.searchTextCache.get(entryId)
    if (!hit) return undefined
    this.searchTextCache.delete(entryId)
    this.searchTextCache.set(entryId, hit)
    return hit.lower
  }

  private evictSearchCache(entryId: string): void {
    const hit = this.searchTextCache.get(entryId)
    if (!hit) return
    this.searchTextCache.delete(entryId)
    this.searchCacheBytes = Math.max(0, this.searchCacheBytes - hit.bytes)
  }

  private clearSearchCache(): void {
    this.searchTextCache.clear()
    this.searchCacheBytes = 0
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

  private async ensureInitialized(mode: InitMode = 'read'): Promise<void> {
    if (this.initialized) return
    if (this.pathsRefused) {
      this.persistenceMode = 'memory-only'
      this.persistenceReason = 'profile-refused'
      this.initialized = true
      return
    }
    if (!this.key) {
      const result = await this.keyStore.key()
      if (result.kind !== 'key') {
        this.persistenceMode = 'memory-only'
        this.persistenceReason = result.reason
        if (result.reason === 'unavailable') {
          if (mode === 'clear') throw new Error('Could not access query history storage.')
          if (mode === 'record') this.initialized = true
          return
        }
        this.initialized = true
        return
      }
      this.key = result.key
      if (result.reset) {
        this.persistenceMode = 'encrypted'
        this.persistenceReason = undefined
        await this.purgeDiskStore()
        this.entries = []
        this.initialized = true
        return
      }
    }
    const loaded = await this.loadIndexFromDisk()
    if (loaded.kind === 'ok') {
      this.persistenceMode = 'encrypted'
      this.persistenceReason = undefined
      this.initialized = true
      return
    }
    this.clearSearchCache()
    this.entries = []
    this.indexWritten = false
    this.indexEpoch = 0
    this.journalFrames = 0
    this.persistenceMode = 'memory-only'
    this.persistenceReason = 'unavailable'
    if (mode === 'clear') {
      throw loaded.error
    }
    if (loaded.pathViolation && mode !== 'read') {
      throw loaded.error
    }
    if (mode === 'record') {
      // Unreadable disk state when recording a new entry: degrade this session to memory-only without touching disk.
      this.key = undefined
      this.initialized = true
    }
  }

  private async hasExistingDiskFiles(): Promise<boolean> {
    const [hasIndex, hasJournal] = await Promise.all([
      lstat(this.indexPath()).then(() => true, error => (error as NodeJS.ErrnoException).code !== 'ENOENT'),
      lstat(this.journalPath()).then(() => true, error => (error as NodeJS.ErrnoException).code !== 'ENOENT')
    ])
    return hasIndex || hasJournal
  }

  private async probeUninitializedStatus(): Promise<ProbedUninitializedStatus | undefined> {
    if (this.initialized || this.key || this.recordingEnabled) return undefined
    if (this.pathsRefused) {
      return { status: this.buildStatusFor('memory-only', 'profile-refused'), storageInaccessible: false }
    }
    if (!this.keyStore.probe) return undefined
    const probed = await this.keyStore.probe()
    if (probed.keyFileError) {
      return { status: this.buildStatusFor('memory-only', 'unavailable'), storageInaccessible: true }
    }
    if (probed.hasKeyFile) return undefined
    // Never call keyStore.key() (which may prompt OS Keychain or create a key file) while recording is opted out and no key file exists.
    if (await this.hasExistingDiskFiles()) {
      return { status: this.buildStatusFor('memory-only', 'unavailable'), storageInaccessible: true }
    }
    return { status: this.buildStatusFor(probed.persistenceMode, probed.persistenceReason), storageInaccessible: false }
  }

  private async purgeDiskStore(): Promise<void> {
    this.searchSeq++
    this.clearSearchCache()
    this.indexWritten = false
    this.indexEpoch = 0
    this.journalFrames = 0
    await removeFileWithRetry(this.indexPath())
    this.journalPendingRemoval = !(await removeFileWithRetry(this.journalPath()))
    try {
      await assertRealDirectory(this.entriesDir())
      const names = await readdir(this.entriesDir())
      await mapBounded(names, 16, name => rm(join(this.entriesDir(), name), { force: true }).catch(() => {}))
    } catch { /* Folder may not exist yet or is unsafe. */ }
  }

  private async loadIndexFromDisk(): Promise<DiskLoadResult> {
    if (!this.key) {
      return { kind: 'read-failed', error: new Error('Could not read query history storage.'), pathViolation: false }
    }
    try {
      await assertRealDirectory(this.dir)
      await assertRealDirectory(this.entriesDir())
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Could not access query history storage.')
      return { kind: 'read-failed', error: err, pathViolation: err.message.startsWith('Query history') }
    }
    let raw: Buffer | undefined
    let journalRaw: Buffer | undefined
    try {
      raw = await readRegularFileVerified(this.indexPath(), maxEncryptedIndexFileBytes)
      journalRaw = await readRegularFileVerified(this.journalPath(), maxEncryptedIndexFileBytes)
    } catch (error) {
      // Transient or non-regular read failure on index or journal: never mark empty state writable or sweep orphans.
      const err = error instanceof Error ? error : new Error('Could not read query history storage.')
      return { kind: 'read-failed', error: err, pathViolation: err.message.startsWith('Query history') }
    }

    this.persistenceMode = 'encrypted'
    this.persistenceReason = undefined
    this.indexWritten = false
    this.indexEpoch = 0
    this.journalFrames = 0

    const byId = new Map<string, QueryHistoryEntry>()
    let hadInvalid = false
    let hadJournalCorrupt = false
    let replayedFrames = 0

    if (raw === undefined && journalRaw === undefined) {
      this.entries = []
      const hasQuarantined = await readdir(this.dir)
        .then(names => names.some(name =>
          name.startsWith(`${indexFileName}.invalid-`) || name.startsWith(`${journalFileName}.invalid-`)
        ))
        .catch(error => (error as NodeJS.ErrnoException).code !== 'ENOENT')
      if (!hasQuarantined) await this.cleanupOrphanFiles()
      return { kind: 'ok' }
    }

    if (raw !== undefined) {
      if (raw.length > maxEncryptedIndexFileBytes) {
        await quarantine(this.indexPath()).catch(() => {})
        if (journalRaw !== undefined) await quarantine(this.journalPath()).catch(() => {})
        this.entries = []
        return { kind: 'ok' }
      }
      let parsedJson: unknown
      try {
        const plain = openHistoryEnvelope(raw, this.key, indexAadId, queryHistoryLimits.maxDecompressedIndexBytes)
        parsedJson = JSON.parse(plain.toString('utf8'))
      } catch {
        // Corrupt or tampered index: quarantine and NEVER run cleanupOrphanFiles() so entry blobs are preserved.
        await quarantine(this.indexPath()).catch(() => {})
        if (journalRaw !== undefined) await quarantine(this.journalPath()).catch(() => {})
        this.entries = []
        return { kind: 'ok' }
      }

      if (
        typeof parsedJson !== 'object' || parsedJson === null
        || (parsedJson as { version?: unknown }).version !== 1
        || !Array.isArray((parsedJson as { entries?: unknown }).entries)
      ) {
        await quarantine(this.indexPath()).catch(() => {})
        if (journalRaw !== undefined) await quarantine(this.journalPath()).catch(() => {})
        this.entries = []
        return { kind: 'ok' }
      }
      const rawEpoch = (parsedJson as { epoch?: unknown }).epoch
      this.indexEpoch = typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0 ? rawEpoch : 0
      const rawEntries = (parsedJson as { entries: unknown[] }).entries
      for (const item of rawEntries) {
        const checked = queryHistoryIndexEntrySchema.safeParse(item)
        if (checked.success && !byId.has(checked.data.id) && byId.size < queryHistoryLimits.maxEntries) {
          byId.set(checked.data.id, checked.data)
        } else {
          hadInvalid = true
        }
      }
      this.indexWritten = true
    }

    let sawStaleEpochFrame = false
    if (journalRaw !== undefined) {
      let offset = 0
      while (offset < journalRaw.length) {
        if (offset + 4 > journalRaw.length) { hadJournalCorrupt = true; break }
        const frameLen = journalRaw.readUInt32BE(offset)
        offset += 4
        if (frameLen === 0 || frameLen > maxJournalFrameBytes || offset + frameLen > journalRaw.length) {
          hadJournalCorrupt = true
          break
        }
        let op: unknown
        try {
          const plain = openHistoryEnvelope(journalRaw.subarray(offset, offset + frameLen), this.key, journalAadId, maxJournalFrameBytes)
          op = JSON.parse(plain.toString('utf8'))
        } catch {
          hadJournalCorrupt = true
          break
        }
        offset += frameLen
        if (typeof op !== 'object' || op === null) { hadJournalCorrupt = true; continue }
        const rec = op as Record<string, unknown>
        if (typeof rec.epoch === 'number' && rec.epoch !== this.indexEpoch) {
          sawStaleEpochFrame = true
          continue
        }
        replayedFrames++
        if (rec.op === 'put') {
          const checked = queryHistoryIndexEntrySchema.safeParse(rec.entry)
          if (checked.success) {
            byId.set(checked.data.id, checked.data)
          } else {
            hadJournalCorrupt = true
          }
          if (Array.isArray(rec.evicted)) {
            for (const evictedId of rec.evicted) if (typeof evictedId === 'string') byId.delete(evictedId)
          }
        } else if (rec.op === 'pin') {
          if (typeof rec.id === 'string' && typeof rec.pinned === 'boolean') {
            const existing = byId.get(rec.id)
            if (existing) byId.set(rec.id, { ...existing, pinned: rec.pinned })
          }
          if (Array.isArray(rec.evicted)) {
            for (const evictedId of rec.evicted) if (typeof evictedId === 'string') byId.delete(evictedId)
          }
        } else if (rec.op === 'del') {
          if (typeof rec.id === 'string') byId.delete(rec.id)
        } else {
          hadJournalCorrupt = true
        }
      }
    }

    const sorted = [...byId.values()].sort(compareEntriesDesc)
    const evictedOnLoad = this.planRetention(sorted)
    this.entries = sorted
    this.journalFrames = replayedFrames

    if (hadInvalid || hadJournalCorrupt) {
      if (hadInvalid) await quarantine(this.indexPath()).catch(() => {})
      if (hadJournalCorrupt) await quarantine(this.journalPath()).catch(() => {})
      let persisted = false
      try {
        await this.persistIndexNow()
        persisted = true
      } catch {
        this.indexWritten = false
        this.journalFrames = 0
      }
      if (persisted && evictedOnLoad.length > 0) {
        await mapBounded(evictedOnLoad, 16, id => this.deleteEntryPayload(id))
      }
      // Preserve other entry blobs when index/journal required salvage rather than sweeping orphans blindly.
      return { kind: 'ok' }
    }

    if (evictedOnLoad.length > 0 || sawStaleEpochFrame || replayedFrames >= journalCompactThreshold) {
      let persisted = false
      try {
        await this.persistIndexNow()
        persisted = true
      } catch {
        this.indexWritten = false
        this.journalFrames = 0
      }
      if (persisted && evictedOnLoad.length > 0) {
        await mapBounded(evictedOnLoad, 16, id => this.deleteEntryPayload(id))
      }
      if (!persisted) return { kind: 'ok' }
    }
    await this.cleanupOrphanFiles()
    return { kind: 'ok' }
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

  private async persistIndexNow(): Promise<void> {
    if (this.persistenceMode !== 'encrypted' || !this.key) return
    await this.ensureDirs()
    try {
      const nextEpoch = this.indexEpoch + 1
      const payload = Buffer.from(JSON.stringify({ version: 1, epoch: nextEpoch, entries: this.entries }), 'utf8')
      const envelope = await sealHistoryEnvelopeAsync(payload, this.key, indexAadId)
      await writeBytesAtomic(this.indexPath(), envelope, { mode: 0o600 })
      this.indexEpoch = nextEpoch
      this.indexWritten = true
      const removedJournal = await removeFileWithRetry(this.journalPath())
      this.journalPendingRemoval = !removedJournal
      this.journalFrames = removedJournal ? 0 : Math.max(1, this.journalFrames)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Query history')) throw error
      throw new Error('Could not write query history.')
    }
  }

  private async persistJournalOrCompact(op: JournalOp): Promise<void> {
    if (this.persistenceMode !== 'encrypted' || !this.key) return
    if (!this.indexWritten || ('evicted' in op && (op.evicted?.length ?? 0) > maxJournalEvictedIds)) {
      await this.persistIndexNow()
      return
    }
    if (this.journalPendingRemoval) {
      const removed = await removeFileWithRetry(this.journalPath())
      if (!removed) {
        await this.persistIndexNow()
        return
      }
      this.journalPendingRemoval = false
      this.journalFrames = 0
    }
    await this.ensureDirs()
    try {
      const plain = Buffer.from(JSON.stringify(op), 'utf8')
      if (plain.length > maxJournalFrameBytes) {
        await this.persistIndexNow()
        return
      }
      const envelope = await sealHistoryEnvelopeAsync(plain, this.key, journalAadId)
      if (envelope.length > maxJournalFrameBytes) {
        await this.persistIndexNow()
        return
      }
      const exists = await assertRegularFileOrMissing(this.journalPath())
      const header = Buffer.allocUnsafe(4)
      header.writeUInt32BE(envelope.length, 0)
      await appendFile(this.journalPath(), Buffer.concat([header, envelope]), { mode: 0o600 })
      if (posix && !exists) await chmod(this.journalPath(), 0o600).catch(() => {})
      this.journalFrames++
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Query history')) throw error
      throw new Error('Could not write query history.')
    }
    // Compaction after a committed journal append is best-effort so a compaction error never rolls back the entry.
    if (this.journalFrames >= journalCompactThreshold) {
      await this.persistIndexNow().catch(() => {})
    }
  }

  private async writeEntryPayload(entryId: string, sqlText: string): Promise<void> {
    if (this.persistenceMode !== 'encrypted' || !this.key) {
      this.memoryPayloads.set(entryId, sqlText)
      return
    }
    await this.ensureDirs()
    try {
      const envelope = await sealHistoryEnvelopeAsync(Buffer.from(sqlText, 'utf8'), this.key, entryId)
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
    this.evictSearchCache(entryId)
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

  private buildStatusFor(
    persistenceMode: QueryHistoryPersistenceMode = this.persistenceMode,
    persistenceReason: QueryHistoryPersistenceReason | undefined = this.persistenceReason
  ): QueryHistoryStatusInfo {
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
      persistenceMode,
      ...persistenceReason ? { persistenceReason } : {},
      entryCount: this.entries.length,
      pinnedCount,
      totalPayloadBytes,
      maxEntries: this.maxEntries,
      maxPayloadBytes: this.maxPayloadBytes,
      ...pinnedBudgetFull ? { pinnedBudgetFull: true } : {}
    }
  }

  private buildStatus(): QueryHistoryStatusInfo {
    return this.buildStatusFor()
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
   * Updates recording state and retention caps. Does NOT eagerly initialize the key store when history has not been
   * initialized yet (C2), avoiding macOS Keychain prompts and `query-history-key.json` creation when history is disabled.
   * Lowered limits are enforced immediately on the first load (`loadIndexFromDisk`) or immediately when already loaded.
   */
  configure(limits: Partial<QueryHistoryStoreLimits>): Promise<QueryHistoryStatusInfo> {
    return this.serial(async () => {
      if (limits.enabled !== undefined) this.recordingEnabled = limits.enabled
      if (limits.maxEntries !== undefined) this.maxEntries = clampEntries(limits.maxEntries)
      if (limits.maxPayloadBytes !== undefined) this.maxPayloadBytes = clampPayloadBytes(limits.maxPayloadBytes)
      if (!this.initialized) return this.buildStatus()
      const prevEntries = [...this.entries]
      const nextEntries = [...this.entries]
      const evicted = this.planRetention(nextEntries)
      if (evicted.length) {
        this.entries = nextEntries
        try {
          await this.persistIndexNow()
        } catch (error) {
          this.entries = prevEntries
          throw error
        }
        await mapBounded(evicted, 16, id => this.deleteEntryPayload(id))
      }
      return this.buildStatus()
    })
  }

  /** Compacts any pending encrypted journal frames into `index.bin`. Safe to call on shutdown or tests. */
  flush(): Promise<void> {
    return this.serial(async () => {
      if (!this.initialized || this.persistenceMode !== 'encrypted' || (this.journalFrames === 0 && !this.journalPendingRemoval)) return
      await this.persistIndexNow()
    })
  }

  /** Flushes pending index compaction and releases the in-memory search text cache. */
  async dispose(): Promise<void> {
    this.searchSeq++
    await this.flush().catch(() => {})
    this.clearSearchCache()
  }

  status(): Promise<QueryHistoryStatusInfo> {
    return this.serial(async () => {
      const probed = await this.probeUninitializedStatus()
      if (probed) return probed.status
      await this.ensureInitialized('read')
      return this.buildStatus()
    })
  }

  record(rawInput: QueryHistoryRecordInput): Promise<QueryHistoryEntry | null> {
    return this.serial(async () => {
      const input = queryHistoryRecordSchema.parse(rawInput)
      if (!this.recordingEnabled) return null
      if (!input.sqlText.trim()) return null
      await this.ensureInitialized('record')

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
        ...input.target ? { target: input.target } : {},
        ...input.database ? { database: input.database.slice(0, queryHistoryLimits.databaseChars) } : {},
        ...input.finalDatabase ? { finalDatabase: input.finalDatabase } : {},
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
      const nextEntries = [...this.entries]
      insertEntryDesc(nextEntries, entry)
      const evicted = this.planRetention(nextEntries)
      this.entries = nextEntries
      try {
        // L1: Persist index/journal BEFORE deleting evicted blobs; roll back on failure.
        await this.persistJournalOrCompact({ op: 'put', epoch: this.indexEpoch, entry, ...evicted.length ? { evicted } : {} })
      } catch (error) {
        this.entries = prevEntries
        await this.deleteEntryPayload(id)
        throw error
      }
      this.cacheSearchText(id, sqlText)
      if (evicted.length) {
        await mapBounded(evicted, 16, evictedId => this.deleteEntryPayload(evictedId))
      }
      return this.entries.some(item => item.id === id) ? entry : null
    })
  }

  async list(rawParams?: QueryHistoryListParams): Promise<QueryHistoryListResult> {
    const params = queryHistoryListSchema.parse(rawParams) ?? {}
    // Snapshot metadata under serial lock, then release before any disk full-text search (H5).
    const snapshot = await this.serial(async () => {
      const probed = await this.probeUninitializedStatus()
      if (probed) {
        return {
          entries: [] as QueryHistoryEntry[],
          mode: probed.status.persistenceMode,
          key: undefined as Buffer | undefined,
          status: probed.status
        }
      }
      await this.ensureInitialized('read')
      return {
        entries: [...this.entries],
        mode: this.persistenceMode,
        key: this.persistenceMode === 'encrypted' ? this.key : undefined,
        status: this.buildStatus()
      }
    })

    const servers = [...new Set(snapshot.entries.map(entry => entry.server))].sort((a, b) => a.localeCompare(b))
    const environments = [...new Set(snapshot.entries.flatMap(entry => entry.environment ? [entry.environment] : []))].sort((a, b) => a.localeCompare(b))

    let filtered = snapshot.entries.filter(entry => {
      if (params.entryId && entry.id !== params.entryId) return false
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
          || (entry.finalDatabase?.toLowerCase().includes(needle) ?? false)
          || (entry.environment?.toLowerCase().includes(needle) ?? false)
          || entry.preview.toLowerCase().includes(needle)
          || (entry.errorSummary?.toLowerCase().includes(needle) ?? false)
        if (metaHit) {
          matched.add(entry.id)
        } else {
          const cached = this.getCachedSearchText(entry.id)
          if (cached !== undefined) {
            if (cached.includes(needle)) matched.add(entry.id)
          } else if (entry.charCount > entry.preview.length) {
            needPayloadScan.push(entry)
          }
        }
      }
      // H5: Non-blocking async per-entry full-text search outside the serial write queue, with superseding generation counter & LRU cache.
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
            if (sql !== null) {
              const stillLive = this.entries.some(item => item.id === entry.id)
              const lower = stillLive ? this.cacheSearchText(entry.id, sql) : sql.toLowerCase()
              if (lower.includes(needle)) matched.add(entry.id)
            }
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
      if (await this.probeUninitializedStatus()) return null
      await this.ensureInitialized('read')
      const entry = this.entries.find(item => item.id === entryId)
      if (!entry) return null
      const sqlText = await this.readEntryPayloadWith(entryId, this.persistenceMode, this.key, false)
      if (sqlText === null) return null
      this.cacheSearchText(entryId, sqlText)
      return { ...entry, sqlText }
    })
  }

  togglePin(rawInput: { readonly entryId: string; readonly pinned?: boolean }): Promise<QueryHistoryEntry | null> {
    return this.serial(async () => {
      const { entryId, pinned } = queryHistoryTogglePinSchema.parse(rawInput)
      if (await this.probeUninitializedStatus()) return null
      await this.ensureInitialized('mutate')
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
        await this.persistJournalOrCompact({ op: 'pin', epoch: this.indexEpoch, id: entryId, pinned: next.pinned, ...evicted.length ? { evicted } : {} })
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
      if (await this.probeUninitializedStatus()) return false
      await this.ensureInitialized('mutate')
      const index = this.entries.findIndex(item => item.id === entryId)
      if (index < 0) return false
      const prevEntries = [...this.entries]
      const nextEntries = [...this.entries]
      nextEntries.splice(index, 1)
      this.entries = nextEntries
      try {
        await this.persistJournalOrCompact({ op: 'del', epoch: this.indexEpoch, id: entryId })
      } catch (error) {
        this.entries = prevEntries
        throw error
      }
      await this.deleteEntryPayload(entryId)
      return true
    })
  }

  clear(rawOptions?: { readonly keepPinned?: boolean }): Promise<QueryHistoryClearResult> {
    return this.serial(async () => {
      const options = queryHistoryClearSchema.parse(rawOptions) ?? {}
      const probed = await this.probeUninitializedStatus()
      if (probed) {
        if (probed.storageInaccessible) throw new Error('Could not access query history storage.')
        return { deleted: 0 }
      }
      await this.ensureInitialized('clear')
      const prevEntries = [...this.entries]
      const toRemove = options.keepPinned ? this.entries.filter(entry => !entry.pinned) : [...this.entries]
      const deletedIds = options.keepPinned && toRemove.length
        ? queryHistoryEntryIdSchema.array().max(queryHistoryLimits.maxEntries).parse(toRemove.map(entry => entry.id)) : undefined
      const remaining = options.keepPinned ? this.entries.filter(entry => entry.pinned) : []
      this.entries = remaining
      try {
        await this.persistIndexNow()
      } catch (error) {
        this.entries = prevEntries
        throw error
      }
      this.searchSeq++
      await mapBounded(toRemove, 16, entry => this.deleteEntryPayload(entry.id))
      await this.cleanupOrphanFiles()
      return { deleted: toRemove.length, ...deletedIds ? { deletedIds } : {} }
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
