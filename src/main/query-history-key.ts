import { randomBytes } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import type { QueryHistoryPersistenceMode, QueryHistoryPersistenceReason } from '../shared/query-history'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import type { SecretCipher } from './secret-cipher'

export const queryHistoryKeyFile = 'query-history-key.json'
export const queryHistoryKeyBytes = 32
const fileLimit = 64 * 1024
const maxCipherBytes = 8192
const keyPrefix = 'varia-query-history:'

const fileSchema = z.object({
  version: z.literal(1),
  key: z.base64().min(1).max(Math.ceil(maxCipherBytes / 3) * 4).optional()
}).strict()
type KeyFile = z.infer<typeof fileSchema>

const within = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => new Promise(resolve => {
  const timer = setTimeout(() => resolve(fallback), ms)
  promise.then(value => { clearTimeout(timer); resolve(value) }, () => { clearTimeout(timer); resolve(fallback) })
})

class Unanswered extends Error {}

export type QueryHistoryKeyResult =
  | { readonly kind: 'key'; readonly key: Buffer; readonly reset?: true }
  | { readonly kind: 'unavailable'; readonly reason: QueryHistoryPersistenceReason }

export interface QueryHistoryKeyStoreOptions {
  readonly timeoutMs?: number
  /** When true (packaged smoke profile), never read or write profile key files on disk. */
  readonly pathsRefused?: boolean
}

/**
 * Dedicated 32-byte AES-256 key store for Local Query Execution History (`<userData>/query-history-key.json`).
 * Reuses `SecretCipher` fail-closed availability checks (rejecting unavailable or Linux `basic_text`/fallback backends)
 * and keeps its own quarantine/reset lifecycle completely independent from `search-index-key.ts`.
 */
export class QueryHistoryKeyStore {
  private work: Promise<unknown> = Promise.resolve()
  private held: Buffer | undefined
  private reset = false
  private readonly timeoutMs: number
  private readonly pathsRefused: boolean

  constructor(private readonly path: string, private readonly cipher: SecretCipher, options: QueryHistoryKeyStoreOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.pathsRefused = options.pathsRefused === true
  }

  /**
   * Read-only availability check that NEVER creates `query-history-key.json` or triggers OS Keychain prompts.
   * Used when reporting status or listing history while opt-in recording is disabled and no store exists on disk.
   */
  async probe(): Promise<{
    readonly persistenceMode: QueryHistoryPersistenceMode
    readonly persistenceReason?: QueryHistoryPersistenceReason
    readonly hasKeyFile: boolean
    readonly keyFileError?: boolean
  }> {
    if (this.pathsRefused) {
      return { persistenceMode: 'memory-only', persistenceReason: 'profile-refused', hasKeyFile: false }
    }
    let hasKeyFile = false
    let keyFileError = false
    try {
      const info = await lstat(this.path)
      if (info.isFile()) hasKeyFile = true
      else keyFileError = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') keyFileError = true
    }
    const state = await within(this.cipher.state(), this.timeoutMs, { available: false as const, reason: 'unavailable' as const })
    if (!state.available) {
      return {
        persistenceMode: 'memory-only',
        persistenceReason: state.reason ?? 'unavailable',
        hasKeyFile,
        ...keyFileError ? { keyFileError: true } : {}
      }
    }
    return { persistenceMode: 'encrypted', hasKeyFile, ...keyFileError ? { keyFileError: true } : {} }
  }

  key(): Promise<QueryHistoryKeyResult> {
    return this.serial(async () => {
      if (this.pathsRefused) return { kind: 'unavailable', reason: 'profile-refused' }
      if (this.held) return this.answer(this.held)
      const state = await within(this.cipher.state(), this.timeoutMs, { available: false as const, reason: 'unavailable' as const })
      if (!state.available) {
        return { kind: 'unavailable', reason: state.reason ?? 'unavailable' }
      }
      try {
        const file = await this.read()
        const opened = file.key ? await this.open(file.key) : undefined
        if (opened === 'unanswered') return { kind: 'unavailable', reason: 'unavailable' }
        if (opened?.key) {
          if (opened.reEncrypt) await this.write({ version: 1, key: await this.seal(opened.key) }).catch(() => {})
          return this.answer(this.held = opened.key)
        }
        const generated = randomBytes(queryHistoryKeyBytes)
        // Seal before quarantining so a declined OS keychain prompt never disturbs the existing key file.
        const sealed = await this.seal(generated)
        if (file.key) {
          await quarantine(this.path).catch(() => {})
          this.reset = true
        }
        await this.write({ version: 1, key: sealed })
        return this.answer(this.held = generated)
      } catch {
        return { kind: 'unavailable', reason: 'unavailable' }
      }
    })
  }

  private answer(key: Buffer): QueryHistoryKeyResult {
    return { kind: 'key', key, ...this.reset ? { reset: true as const } : {} }
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.work.then(run)
    this.work = next.catch(() => {})
    return next
  }

  private async read(): Promise<KeyFile> {
    const read = await readJsonFile(this.path, fileLimit)
    if (read.kind === 'missing') return { version: 1 }
    if (read.kind === 'ok') {
      const parsed = fileSchema.safeParse(read.value)
      if (parsed.success) return parsed.data
    }
    await quarantine(this.path).catch(() => {})
    this.reset = true
    return { version: 1 }
  }

  private write(file: KeyFile): Promise<void> {
    return writeJsonAtomic(this.path, fileSchema.parse(file), fileLimit, 'The query history key file is too large.', { mode: 0o600 })
  }

  private answered<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Unanswered()), this.timeoutMs)
      promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
    })
  }

  private async seal(key: Buffer): Promise<string> {
    return (await this.answered(this.cipher.encrypt(keyPrefix + key.toString('base64')))).toString('base64')
  }

  private async open(cipher: string): Promise<{ key: Buffer; reEncrypt: boolean } | 'unanswered' | undefined> {
    try {
      const { text, reEncrypt } = await this.answered(this.cipher.decrypt(Buffer.from(cipher, 'base64')))
      if (!text.startsWith(keyPrefix)) return undefined
      const key = Buffer.from(text.slice(keyPrefix.length), 'base64')
      return key.length === queryHistoryKeyBytes ? { key, reEncrypt } : undefined
    } catch (error) {
      return error instanceof Unanswered ? 'unanswered' : undefined
    }
  }
}
