import {
  connectionFolderLimits, emptyConnectionFoldersState, parseConnectionFoldersFile, parseConnectionFoldersState,
  type ConnectionFoldersLoad, type ConnectionFoldersState
} from '../shared/connection-folders'
import { quarantine, readJsonFile, writeBytesAtomic, type JsonInvalidReason, type JsonRead } from './json-file'

/** Fixed sentences: never folder names, server names, file content, paths or raw file-system errors. */
export const connectionFoldersSentences = {
  unreadable: 'Connection folders could not be read, so changes are not saved.',
  tooLarge: `Connection folders exceed their size limit of ${connectionFolderLimits.fileBytes / 1024} KiB.`,
  saveFailed: 'Connection folders could not be saved: the file could not be written.'
} as const

const reasons: Record<JsonInvalidReason | 'values', string> = {
  size: `larger than ${connectionFolderLimits.fileBytes / 1024} KiB`,
  encoding: 'not UTF-8',
  json: 'not valid JSON',
  values: 'unsupported values'
}

export interface ConnectionFoldersStoreIo {
  readonly readJsonFile: typeof readJsonFile
  readonly quarantine: typeof quarantine
  readonly writeBytesAtomic: typeof writeBytesAtomic
}

export interface ConnectionFoldersStoreOptions {
  /** True under a packaged smoke debugging profile (`profilePathsRefused(smokeProfile)`): never reads or writes disk. */
  readonly pathsRefused?: boolean
  readonly io?: ConnectionFoldersStoreIo
}

const defaultIo: ConnectionFoldersStoreIo = { readJsonFile, quarantine, writeBytesAtomic }

/**
 * `<userData>/connection-folders.json`: user-named Connection Folders for Connect Dialog and Object Explorer.
 * Serialized queue; unreadable files set `readFailed` so later saves never overwrite them; invalid JSON or schema
 * values are quarantined before resetting. Honors `profilePathsRefused(smokeProfile)`.
 */
export class ConnectionFoldersStore {
  private queue: Promise<void> = Promise.resolve()
  private loaded = false
  private readFailed = false
  private memoryState: ConnectionFoldersState = emptyConnectionFoldersState()
  private readonly io: ConnectionFoldersStoreIo
  private readonly pathsRefused: boolean

  constructor(private readonly path: string, options: ConnectionFoldersStoreOptions = {}) {
    this.io = options.io ?? defaultIo
    this.pathsRefused = !!options.pathsRefused
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private async loadUnlocked(): Promise<ConnectionFoldersLoad> {
    if (this.pathsRefused) {
      this.loaded = true
      this.readFailed = false
      return { state: this.memoryState }
    }
    let read: JsonRead
    try { read = await this.io.readJsonFile(this.path, connectionFolderLimits.fileBytes) } catch {
      if (!this.loaded) this.readFailed = true
      throw new Error(connectionFoldersSentences.unreadable)
    }
    if (read.kind === 'missing') {
      this.loaded = true
      this.readFailed = false
      this.memoryState = emptyConnectionFoldersState()
      return { state: this.memoryState }
    }
    if (read.kind === 'ok') {
      try {
        const state = parseConnectionFoldersFile(read.value)
        this.loaded = true
        this.readFailed = false
        this.memoryState = state
        return { state }
      } catch { /* Quarantined below. */ }
    }
    try { await this.io.quarantine(this.path) } catch {
      if (!this.loaded) this.readFailed = true
      throw new Error(connectionFoldersSentences.unreadable)
    }
    this.loaded = true
    this.readFailed = false
    this.memoryState = emptyConnectionFoldersState()
    const reason = reasons[read.kind === 'invalid' ? read.reason ?? 'json' : 'values']
    return {
      state: this.memoryState,
      warning: `Connection folders were invalid (${reason}) and were reset; the original file was kept.`
    }
  }

  load(): Promise<ConnectionFoldersLoad> {
    return this.serial(() => this.loadUnlocked())
  }

  save(value: unknown): Promise<ConnectionFoldersState> {
    const normalized = parseConnectionFoldersState(value)
    return this.serial(async () => {
      if (this.pathsRefused) {
        this.loaded = true
        this.memoryState = normalized
        return normalized
      }
      if (!this.loaded && !this.readFailed) await this.loadUnlocked()
      if (this.readFailed) throw new Error(connectionFoldersSentences.unreadable)
      const bytes = Buffer.from(JSON.stringify(normalized, null, 2) + '\n')
      if (bytes.length > connectionFolderLimits.fileBytes) throw new Error(connectionFoldersSentences.tooLarge)
      try { await this.io.writeBytesAtomic(this.path, bytes) } catch { throw new Error(connectionFoldersSentences.saveFailed) }
      this.memoryState = normalized
      return normalized
    })
  }
}
