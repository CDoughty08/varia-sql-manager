import {
  emptyExplorerPinsState, explorerPinsLimits, parseExplorerPinsFile, parseExplorerPinsState,
  type ExplorerPinsLoad, type ExplorerPinsState
} from '../shared/explorer/pins'
import { quarantine, readJsonFile, writeBytesAtomic, type JsonInvalidReason, type JsonRead } from './json-file'

const sizeLimitLabel = explorerPinsLimits.fileBytes >= 1024 * 1024 && explorerPinsLimits.fileBytes % (1024 * 1024) === 0
  ? `${explorerPinsLimits.fileBytes / (1024 * 1024)} MiB`
  : `${explorerPinsLimits.fileBytes / 1024} KiB`

/** Fixed sentences: never server names, object names, file content, paths or raw file-system errors. */
export const explorerPinsSentences = {
  unreadable: 'Object Explorer pinned objects could not be read, so changes are not saved.',
  tooLarge: `Object Explorer pinned objects exceed their size limit of ${sizeLimitLabel}.`,
  saveFailed: 'Object Explorer pinned objects could not be saved: the file could not be written.'
} as const

const reasons: Record<JsonInvalidReason | 'values', string> = {
  size: `larger than ${sizeLimitLabel}`,
  encoding: 'not UTF-8',
  json: 'not valid JSON',
  values: 'unsupported values'
}

export interface ExplorerPinsStoreIo {
  readonly readJsonFile: typeof readJsonFile
  readonly quarantine: typeof quarantine
  readonly writeBytesAtomic: typeof writeBytesAtomic
}

export interface ExplorerPinsStoreOptions {
  /** True under a packaged smoke debugging profile (`profilePathsRefused(smokeProfile)`): never reads or writes disk. */
  readonly pathsRefused?: boolean
  readonly io?: ExplorerPinsStoreIo
}

const defaultIo: ExplorerPinsStoreIo = { readJsonFile, quarantine, writeBytesAtomic }

/**
 * `<userData>/explorer-pins.json`: per-server Object Explorer pinned objects.
 * Serialized queue; unreadable files set `readFailed` so later saves never overwrite them; invalid JSON or schema
 * values are quarantined before resetting. Honors `profilePathsRefused(smokeProfile)`.
 */
export class ExplorerPinsStore {
  private queue: Promise<void> = Promise.resolve()
  private loaded = false
  private readFailed = false
  private memoryState: ExplorerPinsState = emptyExplorerPinsState()
  private readonly io: ExplorerPinsStoreIo
  private readonly pathsRefused: boolean

  constructor(private readonly path: string, options: ExplorerPinsStoreOptions = {}) {
    this.io = options.io ?? defaultIo
    this.pathsRefused = !!options.pathsRefused
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  private async loadUnlocked(): Promise<ExplorerPinsLoad> {
    if (this.pathsRefused) {
      this.loaded = true
      this.readFailed = false
      return { state: this.memoryState }
    }
    let read: JsonRead
    try { read = await this.io.readJsonFile(this.path, explorerPinsLimits.fileBytes) } catch {
      if (!this.loaded) this.readFailed = true
      throw new Error(explorerPinsSentences.unreadable)
    }
    if (read.kind === 'missing') {
      this.loaded = true
      this.readFailed = false
      this.memoryState = emptyExplorerPinsState()
      return { state: this.memoryState }
    }
    if (read.kind === 'ok') {
      try {
        const state = parseExplorerPinsFile(read.value)
        this.loaded = true
        this.readFailed = false
        this.memoryState = state
        return { state }
      } catch { /* Quarantined below. */ }
    }
    try { await this.io.quarantine(this.path) } catch {
      if (!this.loaded) this.readFailed = true
      throw new Error(explorerPinsSentences.unreadable)
    }
    this.loaded = true
    this.readFailed = false
    this.memoryState = emptyExplorerPinsState()
    const reason = reasons[read.kind === 'invalid' ? read.reason ?? 'json' : 'values']
    return {
      state: this.memoryState,
      warning: `Object Explorer pinned objects were invalid (${reason}) and were reset; the original file was kept.`
    }
  }

  load(): Promise<ExplorerPinsLoad> {
    return this.serial(() => this.loadUnlocked())
  }

  save(value: unknown): Promise<ExplorerPinsState> {
    const normalized = parseExplorerPinsState(value)
    return this.serial(async () => {
      if (this.pathsRefused) {
        this.loaded = true
        this.memoryState = normalized
        return normalized
      }
      if (!this.loaded && !this.readFailed) await this.loadUnlocked()
      if (this.readFailed) throw new Error(explorerPinsSentences.unreadable)
      const bytes = Buffer.from(JSON.stringify(normalized) + '\n')
      if (bytes.length > explorerPinsLimits.fileBytes) throw new Error(explorerPinsSentences.tooLarge)
      try { await this.io.writeBytesAtomic(this.path, bytes) } catch { throw new Error(explorerPinsSentences.saveFailed) }
      this.memoryState = normalized
      return normalized
    })
  }
}
