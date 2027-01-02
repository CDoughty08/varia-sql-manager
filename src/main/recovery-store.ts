import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { documentKinds, type DocumentKind } from '../shared/contracts'
import { recoveryCapMessage, recoveryLimits, recoveryTargetSchema, type RecoveryEntry, type RecoveryWrite } from '../shared/files/recovery'
import { mapBounded } from './async-pool'
import { quarantine, readJsonFile, writeBytesAtomic } from './json-file'
import type { SettingsStore } from './settings-store'
import { fileKinds, maxDocumentCharacters } from './sql-files'
import { providerIds } from '../shared/providers'
import { jobKeySchema } from '../shared/bigquery/jobs'
import { isKeptCustomKind, keptCustomKinds, keptCustomMaxChars, type KeptCustomKind, type RestoredDocument } from '../shared/files/session'

const fits = (value: { kind: DocumentKind | KeptCustomKind; text: string }) => value.text.length <= (isKeptCustomKind(value.kind) ? keptCustomMaxChars(value.kind) : fileKinds[value.kind].maxChars)
/** A kept custom document's copy (Agent document or Table Designer) is its state: never a file, a provider or a job key. */
const customShaped = (value: { kind: string; fileId?: string; path?: string; fileSha256?: string; provider?: string; jobKey?: string; targetId?: string; target?: unknown; multiMode?: string; multiTargets?: readonly unknown[]; crossView?: string }) => !isKeptCustomKind(value.kind)
  ? (value.target === undefined && (value.targetId === undefined || (value.kind === 'sql' && !value.multiMode)))
  : ((!value.target || value.targetId !== undefined) && value.fileId === undefined && value.path === undefined && value.fileSha256 === undefined && value.provider === undefined && value.jobKey === undefined && value.multiMode === undefined && value.multiTargets === undefined && value.crossView === undefined)
const keptKind = z.enum([...documentKinds, ...keptCustomKinds])
const eol = z.enum(['crlf', 'lf'])
const name = z.string().min(1).max(recoveryLimits.nameChars)
const server = z.string().min(1).max(recoveryLimits.serverChars)
const database = z.string().min(1).max(recoveryLimits.datasetChars)
const provider = z.enum(providerIds)
/** SQL Server's 128 characters, and BigQuery's 1,024 for a dataset on BigQuery records only. */
const databaseFits = (value: { provider?: string; database?: string }) => value.provider === 'bigquery' || (value.database ?? '').length <= recoveryLimits.databaseChars
const multiTargetRecoverySchema = z.object({
  provider,
  database: z.string().max(recoveryLimits.datasetChars),
  enabled: z.boolean(),
  lastServer: server.optional()
}).strict()
  .refine(target => target.provider === 'bigquery' || target.database.length <= recoveryLimits.databaseChars, 'A database name has at most 128 characters.')
const multiFields = {
  multiMode: z.enum(['same', 'cross']).optional(),
  multiTargets: z.array(multiTargetRecoverySchema).max(recoveryLimits.multiTargets).optional(),
  crossView: z.enum(['split', 'file']).optional()
}
const multiShaped = (value: { kind: string; jobKey?: string; targetId?: string; multiMode?: 'same' | 'cross'; multiTargets?: readonly { provider: string }[]; crossView?: 'split' | 'file' }) => {
  if (value.multiMode === undefined) return value.multiTargets === undefined && value.crossView === undefined
  if (value.multiTargets === undefined || value.kind !== 'sql') return false
  if (value.crossView !== undefined && value.multiMode !== 'cross') return false
  if (value.multiMode === 'same' && new Set(value.multiTargets.map(target => target.provider)).size > 1) return false
  return value.jobKey === undefined && value.targetId === undefined
}
// Lower-case, as crypto.randomUUID() makes them: a record has one file name, so the caps, the list and the purge all see it.
const recordId = z.uuid().regex(/^[0-9a-f-]{36}$/, 'An AutoRecover id is a lower-case uuid.')
/** varia:recovery-write: the query's text, at most its kind's limit, and what the dialog shows about it. */
export const recoveryWriteSchema = z.object({
  id: recordId, name, kind: keptKind, fileId: z.uuid().optional(), eol, server: server.optional(), database: database.optional(), provider: provider.optional(), jobKey: jobKeySchema.optional(), targetId: z.uuid().optional(), target: recoveryTargetSchema.optional(), text: z.string().max(maxDocumentCharacters), ...multiFields
}).strict().refine(fits, 'The document is too large for AutoRecover.').refine(databaseFits, 'A database name has at most 128 characters.').refine(customShaped, 'A kept custom document keeps only its state.').refine(multiShaped, 'Multi-server query targets must match the tab mode.')
export const recoveryDiscardSchema = z.object({ ids: z.array(recordId).min(1).max(recoveryLimits.discardIds) }).strict()
export const recoveryTakeSchema = z.object({ id: recordId }).strict()

/** One record, `<id>.json`. `owner` is the main process (`instance`) and renderer generation that wrote or took it.
 *  Version 2 (0.10.0, `WorkbenchAutoRecover/`) adds the query's provider and its file's disk fingerprint (`fileSha256`, the
 *  version its text was based on, so Save can tell a change made while Varia was closed); version 3 adds multi-server /
 *  cross-engine target hints (`multiMode`, `multiTargets`, `crossView`) and non-secret kept custom document target registration
 *  (`target`). Older records read forward as version 3. */
const recordFields = {
  id: recordId, owner: z.object({ instance: z.uuid(), generation: z.int().min(0) }).strict(),
  name, kind: z.enum(documentKinds), path: z.string().min(1).max(recoveryLimits.pathChars).optional(), eol, server: server.optional(), database: database.optional(),
  savedAt: z.iso.datetime(), text: z.string().max(maxDocumentCharacters)
}
const v1RecordSchema = z.object({ ...recordFields, version: z.literal(1), database: z.string().min(1).max(recoveryLimits.databaseChars).optional() }).strict().refine(fits)
const v2RecordSchema = z.object({ ...recordFields, version: z.literal(2), kind: keptKind, provider: provider.optional(), fileSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(), jobKey: jobKeySchema.optional(), targetId: z.uuid().optional() }).strict().refine(fits).refine(databaseFits).refine(customShaped)
const v3RecordSchema = z.object({ ...recordFields, version: z.literal(3), kind: keptKind, provider: provider.optional(), fileSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(), jobKey: jobKeySchema.optional(), targetId: z.uuid().optional(), target: recoveryTargetSchema.optional(), ...multiFields }).strict().refine(fits).refine(databaseFits).refine(customShaped).refine(multiShaped)
export const recoveryRecordSchema = z.union([
  v3RecordSchema,
  v2RecordSchema.transform(record => ({ ...record, version: 3 as const })),
  v1RecordSchema.transform(record => ({ ...record, version: 3 as const }))
])
const recordSchema = recoveryRecordSchema
export type RecoveryRecord = z.infer<typeof v3RecordSchema>

function matchesSession(record: RecoveryRecord, document: RestoredDocument): boolean {
  if (record.kind !== document.kind || record.name !== document.name || record.path !== document.file?.path
    || record.text !== document.text || record.eol !== document.eol || record.jobKey !== document.jobKey
    || (record.provider ?? 'sqlserver') !== (document.provider ?? 'sqlserver') || record.multiMode !== document.multiMode) return false
  if (isKeptCustomKind(document.kind)) return record.targetId === document.targetId && record.database === document.database
  // A deliberately disconnected tab keeps the workspace association but its recovery
  // copy must not authorize retaining a live connection from an earlier session.
  if (record.targetId !== (document.attachWanted === false ? undefined : document.targetId)) return false
  if (record.kind === 'sql' && !record.multiMode && record.server
    && (record.server !== document.server || (record.database ?? '') !== (document.database ?? ''))) return false
  const targets = record.multiTargets ?? []
  return targets.length === (document.multiTargets?.length ?? 0) && targets.every((target, index) => {
    const other = document.multiTargets?.[index]
    return other?.provider === target.provider && other.database === target.database
      && other.enabled === target.enabled && other.lastServer === target.lastServer
  })
}

// In any case: this version names records only in lower case, but one in upper case (written by hand, or by a build
// before that rule) still counts against the caps and is purged; `list` quarantines it rather than offer it.
const recordName = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i
/** What a quarantine (`readJsonFile`'s callers' `quarantine`) leaves of an invalid record, and an interrupted write's temporary file. */
const leftover = /^([0-9a-f-]{36}\.json\.invalid-[0-9a-f-]{36}\.json|\.varia-[0-9a-f-]{36}\.tmp)$/i
const dayMs = 86_400_000
const posix = process.platform !== 'win32'

export interface RecoveryStoreOptions {
  /** This main process; records another one wrote are offered. */
  readonly instance?: string
  readonly now?: () => Date
  /** Smaller caps, for tests: records and bytes in all. */
  readonly caps?: { readonly records: number; readonly totalBytes: number }
  /** `take` hands out a record without its file's path (sandbox-guard.ts's `profilePathsRefused`), so the query is
   *  recovered without a file. The Recover dialog still names the path, which it only shows. */
  readonly pathsRefused?: boolean
}
interface RecordFile { readonly id: string; readonly file: string; readonly canonical: boolean; readonly size: number; readonly mtimeMs: number }
interface Listed { readonly size: number; readonly mtimeMs: number; readonly entry: RecoveryEntry; readonly owner: RecoveryRecord['owner'] }

/**
 * `<userData>/WorkbenchProfile-v2/WorkbenchAutoRecover/` (0.9.0's `AutoRecover/`, migrated at startup by profile-migration.ts): a copy of each query with unsaved changes, kept until the query is saved, closed or
 * discarded, so a crash, a kill or a power loss does not lose it. The folder is 0700 and each record 0600 on POSIX
 * (Windows' user profile is the user's alone), and each is written atomically. Records hold the query's text and what
 * the Recover dialog shows (name, original path, server, database), never results, connections or credentials.
 *
 * A record belongs to the main process and renderer generation that wrote it. A page may write only a new record or
 * one its own generation owns, so it cannot replace what an earlier page left before that is offered; `list` offers
 * every other record: an earlier run's (the app crashed or was killed) and an earlier generation's (the renderer
 * crashed, hung, or reloaded). Taking a record moves it to the current generation, which protects it until the
 * reopened query writes or discards it. Work runs one task at a time; nothing here logs a record's content.
 */
export class RecoveryStore {
  readonly instance: string
  private queue: Promise<void> = Promise.resolve()
  /** Records this process owns, by the generation that may write or discard them. */
  private owned = new Map<string, number>()
  /** Records `list` offered, by the generation it offered them to: it may take or discard them. */
  private offered = new Map<string, number>()
  /** File registrations a disk session reopened before the user decided about a later copy. */
  private sessionFiles = new Map<string, { generation: number; fileId: string }>()
  /** Valid through an explicit Reload Window, including tabs that have never reached the first timer tick. */
  private reservations = new Map<string, number>()
  /** What `list` read of each record, while its size and time are unchanged: a record is parsed once. */
  private listed = new Map<string, Listed>()
  private prepared = false
  constructor(private readonly dir: string, private readonly options: RecoveryStoreOptions = {}) {
    this.instance = options.instance ?? randomUUID()
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }
  private now(): Date { return this.options.now?.() ?? new Date() }
  private path(id: string): string { return join(this.dir, id + '.json') }
  /** Whether `generation` of this process has kept any query: the crash and hang prompts say AutoRecover has them. */
  hasRecords(generation: number): boolean { return [...this.owned.values()].includes(generation) }

  /** The folder, created user-only; one created before (or by an older version) is made user-only again. */
  private async prepare(): Promise<void> {
    if (this.prepared) return
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    if (posix) await chmod(this.dir, 0o700)
    this.prepared = true
  }
  /** Record files and their sizes, other than `except`'s own file; none while the folder does not exist. `id` is lower-case,
   *  and `canonical` says whether the file is named so. */
  private async records(except?: string): Promise<RecordFile[]> {
    let names: string[]
    try { names = await readdir(this.dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const matching: { id: string; file: string }[] = []
    for (const file of names) {
      const id = recordName.exec(file)?.[1]?.toLowerCase()
      if (!id || (except !== undefined && file === except + '.json')) continue
      matching.push({ id, file })
    }
    const stated = await mapBounded(matching, 16, async ({ id, file }): Promise<RecordFile | undefined> => {
      try {
        const info = await stat(join(this.dir, file))
        if (info.isFile()) return { id, file, canonical: file === id + '.json', size: info.size, mtimeMs: info.mtimeMs }
      } catch { /* Removed meanwhile. */ }
      return undefined
    })
    return stated.filter((item): item is RecordFile => item !== undefined)
  }

  /**
   * Keeps `request`'s query for `generation`, replacing that generation's earlier copy. A record another process or
   * generation owns is refused, and so is a write past 64 records or 256 MB in all.
   */
  write(request: RecoveryWrite & { readonly path?: string; readonly fileSha256?: string }, generation: number): Promise<void> {
    return this.serial(async () => {
      const mine = this.owned.get(request.id)
      if (mine !== undefined && mine !== generation) throw new Error('This AutoRecover copy belongs to an earlier window.')
      if (mine === undefined && await stat(this.path(request.id)).then(() => true, () => false)) throw new Error('This AutoRecover copy belongs to an earlier window.')
      const record: RecoveryRecord = {
        version: 3, id: request.id, owner: { instance: this.instance, generation }, name: request.name, kind: request.kind,
        ...request.path && request.path.length <= recoveryLimits.pathChars ? { path: request.path, fileSha256: request.fileSha256 } : {}, eol: request.eol,
        ...request.server ? { server: request.server } : {}, ...request.database ? { database: request.database } : {}, ...request.provider ? { provider: request.provider } : {}, ...request.jobKey ? { jobKey: request.jobKey } : {},
        ...request.targetId ? { targetId: request.targetId } : {},
        ...request.target ? { target: request.target } : {},
        ...request.multiMode ? { multiMode: request.multiMode } : {},
        ...request.multiTargets ? {
          multiTargets: request.multiTargets.map(target => ({
            provider: target.provider, database: target.database, enabled: target.enabled,
            ...target.lastServer ? { lastServer: target.lastServer } : {}
          }))
        } : {},
        ...request.crossView ? { crossView: request.crossView } : {},
        savedAt: this.now().toISOString(), text: request.text
      }
      const bytes = Buffer.from(JSON.stringify(record) + '\n')
      if (bytes.length > recoveryLimits.recordBytes) throw new Error('The document is too large for AutoRecover.')
      const others = await this.records(request.id)
      const caps = this.options.caps ?? recoveryLimits
      if (others.length + 1 > caps.records || others.reduce((total, other) => total + other.size, 0) + bytes.length > caps.totalBytes) throw new Error(recoveryCapMessage)
      await this.prepare()
      await writeBytesAtomic(this.path(request.id), bytes, { mode: 0o600 })
      this.owned.set(request.id, generation)
      this.listed.delete(request.id)
    })
  }

  /**
   * The records `generation` may recover, newest first, without their text: every record but those it owns. An invalid
   * record is quarantined beside the others (never offered, and purged with them).
   */
  list(generation: number): Promise<RecoveryEntry[]> {
    return this.serial(async () => {
      const files = await this.records()
      const nonCanonical = files.filter(file => !file.canonical)
      if (nonCanonical.length) {
        await mapBounded(nonCanonical, 16, file => quarantine(join(this.dir, file.file)).catch(() => {}))
      }
      const canonical = files.filter(file => file.canonical)
      const toRead = canonical.filter(file => {
        const listed = this.listed.get(file.id)
        return !listed || listed.size !== file.size || listed.mtimeMs !== file.mtimeMs
      })
      const unreadable = new Set<string>()
      if (toRead.length) {
        // One record that cannot be read now (locked, access denied) is left for a later list.
        const loaded = await mapBounded(toRead, 8, async file => ({ file, record: await this.read(file.id).catch(() => undefined) }))
        for (const item of loaded) {
          if (!item) continue
          if (!item.record) { unreadable.add(item.file.id); continue }
          this.listed.set(item.file.id, { size: item.file.size, mtimeMs: item.file.mtimeMs, owner: item.record.owner, entry: entryOf(item.record) })
        }
      }
      const entries: RecoveryEntry[] = []
      for (const file of canonical) {
        if (unreadable.has(file.id)) continue
        const listed = this.listed.get(file.id)
        if (!listed) continue
        const owner = this.owned.get(file.id) ?? (listed.owner.instance === this.instance ? listed.owner.generation : undefined)
        if (owner === generation) continue
        this.offered.set(file.id, generation)
        entries.push(listed.entry)
      }
      return entries.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.name.localeCompare(b.name))
    })
  }

  /** The job keys of every readable copy, whoever owns it: a BigQuery query that may still be recovered keeps its jobs. */
  jobKeys(): Promise<string[]> {
    return this.serial(async () => {
      const canonical = (await this.records()).filter(file => file.canonical)
      // A copy that cannot be read now may still reopen: the caller asks about nothing rather than about its jobs.
      const loaded = await mapBounded(canonical, 8, file => this.read(file.id))
      const keys: string[] = []
      for (const record of loaded) if (record?.jobKey) keys.push(record.jobKey)
      return keys
    })
  }

  reserved(id: string, generation: number): boolean { return this.reservations.get(id) === generation }

  /** Only an identical copy can be claimed silently. A changed one remains available for Recover or Discard. */
  bindSession(documents: readonly RestoredDocument[], generation: number): Promise<RestoredDocument[]> {
    return this.serial(async () => {
      this.sessionFiles.clear()
      this.reservations.clear()
      const restored = await mapBounded(documents, 8, async (document): Promise<RestoredDocument> => {
        const id = document.recoveryId
        if (!id) return document
        this.reservations.set(id, generation)
        if (this.owned.get(id) === generation) return document // Verified Reload Window handoff.
        let record
        try { record = await this.read(id) }
        catch { return { ...document, recoveryState: 'pending' } }
        if (!record) return { ...document, recoveryState: 'new' }
        if (matchesSession(record, document)) {
          this.owned.set(id, generation)
          this.offered.delete(id)
          return { ...document, recoveryState: 'current' }
        }
        if (document.file && document.file.path === record.path && record.kind === document.kind) {
          this.sessionFiles.set(id, { generation, fileId: document.file.id })
        }
        return { ...document, recoveryState: 'pending' }
      })
      return restored.map(document => document!)
    })
  }

  /** A record offered to `generation`, with its text, moved to that generation. One the generation already took (or wrote)
   *  is not offered to it again: two tabs would share one record, and closing either would delete the other's copy. */
  take(id: string, generation: number): Promise<RecoveryRecord & { readonly restoredFileId?: string }> {
    return this.serial(async () => {
      if (this.offered.get(id) !== generation) throw new Error('This document is no longer offered for recovery.')
      const record = await this.read(id)
      if (!record) throw new Error('The AutoRecover copy of this document could not be read.')
      this.owned.set(id, generation)
      this.offered.delete(id)
      const restored = this.sessionFiles.get(id)
      this.sessionFiles.delete(id)
      if (!this.options.pathsRefused) return restored?.generation === generation ? { ...record, restoredFileId: restored.fileId } : record
      const { path: _path, fileSha256: _baseline, ...withoutFile } = record
      return withoutFile
    })
  }

  /** A reopened pin takes its matching copy from the source page or an interrupted restore of the same checkpoint. */
  resumeReloaded(id: string, sourceGeneration: number, generation: number,
    document: Pick<RestoredDocument, 'text' | 'kind' | 'eol' | 'recoveryId' | 'file'>): Promise<boolean> {
    return this.serial(async () => {
      const owner = this.owned.get(id)
      if (owner === undefined || owner < sourceGeneration || owner > generation) return false
      const record = await this.read(id)
      if (!record || record.kind !== document.kind) return false
      // The reload checkpoint can be newer than the timer. Only a reservation main carried from the
      // source page *and* a copy that page owns can resume without a text match.
      const reserved = document.recoveryId === id && record.path === document.file?.path
      if (!reserved && (record.text !== document.text || record.eol !== document.eol)) return false
      this.owned.set(id, generation)
      this.offered.delete(id)
      return true
    })
  }

  /** Deletes records `generation` owns or was offered; any other id is left alone. */
  discard(ids: readonly string[], generation: number): Promise<void> {
    return this.serial(async () => {
      for (const id of ids) if (this.owned.get(id) === generation || this.offered.get(id) === generation) await this.remove(id)
    })
  }
  /** Deletes every record `generation` owns: its window closed after each query was saved or discarded. */
  discardOwned(generation: number): Promise<void> {
    return this.serial(async () => {
      for (const [id, owner] of [...this.owned]) if (owner === generation) await this.remove(id)
    })
  }

  /**
   * Deletes records, quarantined records, and interrupted writes older than `keepDays` (Keep AutoRecover information
   * for), by when they were last written. It waits for the setting, and deletes nothing when settings could not be read.
   * Temporary files are always leftovers: no write runs alongside this.
   */
  async purge(keepDays: Promise<number>): Promise<void> {
    let days: number
    try { days = await keepDays } catch { return }
    if (!Number.isSafeInteger(days) || days < 1) return
    return this.serial(async () => {
      let names: string[]
      try { names = await readdir(this.dir) } catch { return }
      const cutoff = this.now().getTime() - days * dayMs
      const candidates: { file: string; id: string | undefined; temporary: boolean }[] = []
      for (const file of names) {
        const id = recordName.exec(file)?.[1]?.toLowerCase(), temporary = file.startsWith('.varia-')
        if ((!id && !leftover.test(file)) || (id && file === id + '.json' && this.owned.has(id))) continue
        candidates.push({ file, id, temporary })
      }
      await mapBounded(candidates, 16, async ({ file, id, temporary }) => {
        try {
          const info = await stat(join(this.dir, file))
          if (info.isFile() && (temporary || info.mtimeMs < cutoff)) {
            await rm(join(this.dir, file), { force: true })
            if (id && file === id + '.json') { this.listed.delete(id); this.offered.delete(id) }
          }
        } catch { /* Removed meanwhile, or locked: the next start tries again. */ }
      })
    })
  }

  private async remove(id: string): Promise<void> {
    await rm(this.path(id), { force: true })
    this.owned.delete(id)
    this.offered.delete(id)
    this.sessionFiles.delete(id)
    this.listed.delete(id)
  }
  /** A record, or undefined when it is gone or invalid (then quarantined). Read failures are thrown. */
  private async read(id: string): Promise<RecoveryRecord | undefined> {
    const read = await readJsonFile(this.path(id), recoveryLimits.recordBytes)
    if (read.kind === 'missing') return undefined
    const parsed = read.kind === 'ok' ? recordSchema.safeParse(read.value) : undefined
    if (parsed?.success && parsed.data.id === id) return parsed.data
    await quarantine(this.path(id)).catch(() => {})
    this.listed.delete(id)
    return undefined
  }
}

const retentionKey = 'environment.autoRecover.keepDays'
/**
 * Keep AutoRecover information for, for the startup purge, once settings load. It rejects (and the purge deletes nothing)
 * when settings.json cannot be read, or held a retention that was reset to the default because the file or that value
 * was invalid: the user may have chosen to keep copies longer.
 */
export async function retentionDays(settings: Pick<SettingsStore, 'load' | 'wasReset'>): Promise<number> {
  const { values } = await settings.load()
  if (settings.wasReset(retentionKey)) throw new Error('Keep AutoRecover information for was reset.')
  return values[retentionKey]
}

const entryOf = (record: RecoveryRecord): RecoveryEntry => ({
  id: record.id, name: record.name, kind: record.kind, ...record.path ? { path: record.path } : {}, savedAt: record.savedAt, characters: record.text.length,
  ...record.server ? { server: record.server } : {}, ...record.database ? { database: record.database } : {}
})
