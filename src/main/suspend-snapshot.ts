import { z } from 'zod'
import {
  boundSnapshots, serializeSuspendSnapshotFile, suspendSnapshotErrors, suspendSnapshotFileSchema,
  suspendSnapshotLimits, suspendSnapshotSchema, upsertSnapshot,
  type SuspendSnapshot, type SuspendSnapshotLoad, type SuspendSnapshotSaveResult
} from '../shared/agent/suspend-snapshot'
import { quarantine, readJsonFile, writeBytesAtomic, type JsonInvalidReason, type JsonRead } from './json-file'
import { profilePathsRefused } from './sandbox-guard'

/** Fixed sentences: never file content, paths or raw file-system errors. */
export const suspendSnapshotSentences = {
  unreadable: 'Agent suspend snapshots could not be read, so changes are not saved.',
  capReached: suspendSnapshotErrors.capReached,
  tooLarge: suspendSnapshotErrors.tooLarge,
  saveFailed: 'Agent suspend snapshots could not be saved: the file could not be written.'
} as const

const reasons: Record<JsonInvalidReason | 'values', string> = {
  size: `larger than ${suspendSnapshotLimits.fileBytes / 1024} KiB`,
  encoding: 'not UTF-8',
  json: 'not valid JSON',
  values: 'unsupported values'
}

export interface SuspendSnapshotStoreIo {
  readonly readJsonFile: typeof readJsonFile
  readonly quarantine: typeof quarantine
  readonly writeBytesAtomic: typeof writeBytesAtomic
}

export interface SuspendSnapshotStoreOptions {
  readonly io?: SuspendSnapshotStoreIo
  /** When true (or when `smokeProfile` triggers `profilePathsRefused`), the store stays in memory and never reads or writes disk. */
  readonly pathsRefused?: boolean
  readonly smokeProfile?: string | null
}

const defaultIo: SuspendSnapshotStoreIo = { readJsonFile, quarantine, writeBytesAtomic }

/**
 * `<userData>/agent-suspend-snapshots.json`: persisted Maintenance "Suspend & Restore" Snapshots for SQL Server Agent.
 * Non-secret, strictly validated with Zod, bounded to 20 active snapshots / 512 KiB compact JSON, written atomically,
 * with corrupt files quarantined and transient read failures retried without ever overwriting an unreadable file.
 */
export class SuspendSnapshotStore {
  private queue: Promise<void> = Promise.resolve()
  private loaded = false
  private readFailed = false
  private snapshots: SuspendSnapshot[] = []
  private readonly idSchema = z.uuid()
  private readonly io: SuspendSnapshotStoreIo
  private readonly pathsRefused: boolean

  constructor(private readonly path: string, options: SuspendSnapshotStoreIo | SuspendSnapshotStoreOptions = {}) {
    if ('readJsonFile' in options) {
      this.io = options
      this.pathsRefused = false
    } else {
      this.io = options.io ?? defaultIo
      this.pathsRefused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
    }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private async ensureLoaded(): Promise<SuspendSnapshotLoad> {
    if (this.loaded && !this.readFailed) return { snapshots: [...this.snapshots] }
    if (this.pathsRefused) {
      this.snapshots = []
      this.loaded = true
      this.readFailed = false
      return { snapshots: [] }
    }
    let read: JsonRead
    try { read = await this.io.readJsonFile(this.path, suspendSnapshotLimits.fileBytes) } catch {
      this.readFailed = true
      this.loaded = false
      throw new Error(suspendSnapshotSentences.unreadable)
    }
    if (read.kind === 'missing') {
      this.snapshots = []
      this.loaded = true
      this.readFailed = false
      return { snapshots: [] }
    }
    if (read.kind === 'ok') {
      const parsed = suspendSnapshotFileSchema.safeParse(read.value)
      if (parsed.success) {
        const { kept } = boundSnapshots(parsed.data.snapshots)
        this.snapshots = [...kept]
        this.loaded = true
        this.readFailed = false
        return { snapshots: [...this.snapshots] }
      }
    }
    try { await this.io.quarantine(this.path) } catch {
      this.readFailed = true
      this.loaded = false
      throw new Error(suspendSnapshotSentences.unreadable)
    }
    this.snapshots = []
    this.loaded = true
    this.readFailed = false
    const reason = reasons[read.kind === 'invalid' ? read.reason ?? 'json' : 'values']
    return {
      snapshots: [],
      warning: `Agent suspend snapshots were invalid (${reason}) and were reset; the original file was kept.`
    }
  }

  load(): Promise<SuspendSnapshotLoad> {
    return this.serial(() => this.ensureLoaded())
  }

  save(value: unknown): Promise<SuspendSnapshotSaveResult> {
    const snapshot = suspendSnapshotSchema.parse(value)
    return this.serial(async () => {
      // Retry reading from disk if a previous read failed (e.g. AV/OneDrive lock released),
      // while still refusing to write if the file remains unreadable.
      if (!this.loaded || this.readFailed) await this.ensureLoaded()
      const upserted = upsertSnapshot(this.snapshots, snapshot)
      if (!upserted.ok) throw new Error(upserted.error)
      await this.writeSerialized(upserted.json, upserted.bytes)
      this.snapshots = [...upserted.snapshots]
      return { snapshot, snapshots: [...this.snapshots], pruned: 0 }
    })
  }

  remove(id: unknown): Promise<readonly SuspendSnapshot[]> {
    const validId = this.idSchema.parse(id)
    return this.serial(async () => {
      if (!this.loaded || this.readFailed) await this.ensureLoaded()
      const next = this.snapshots.filter(item => item.id !== validId)
      if (next.length !== this.snapshots.length) {
        const { json, bytes } = serializeSuspendSnapshotFile(next)
        await this.writeSerialized(json, bytes)
        this.snapshots = next
      }
      return [...this.snapshots]
    })
  }

  private async writeSerialized(json: string, byteLength: number): Promise<void> {
    if (byteLength > suspendSnapshotLimits.fileBytes) throw new Error(suspendSnapshotSentences.tooLarge)
    if (this.pathsRefused) return
    const bytes = Buffer.from(json, 'utf8')
    if (bytes.length > suspendSnapshotLimits.fileBytes) throw new Error(suspendSnapshotSentences.tooLarge)
    try { await this.io.writeBytesAtomic(this.path, bytes) } catch { throw new Error(suspendSnapshotSentences.saveFailed) }
  }
}
