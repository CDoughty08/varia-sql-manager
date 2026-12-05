import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { z } from 'zod'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'
import { samePath } from './sql-files'

export const ssisRecentKinds = ['sln', 'slnx', 'dtproj', 'dtsx'] as const
export type SsisRecentKind = typeof ssisRecentKinds[number]

export const ssisRecentLimits = {
  entries: 50,
  fileBytes: 256 * 1024,
  pathChars: 4096,
  nameChars: 260,
  openedAtChars: 40,
  targetSqlChars: 32,
  maxProjectCount: 1000
} as const

export const ssisRecentEntrySchema = z.object({
  path: z.string().min(1).max(ssisRecentLimits.pathChars),
  kind: z.enum(ssisRecentKinds),
  openedAt: z.iso.datetime().max(ssisRecentLimits.openedAtChars),
  pinned: z.boolean().optional(),
  targetSqlVersion: z.string().min(1).max(ssisRecentLimits.targetSqlChars).optional(),
  projectCount: z.number().int().min(0).max(ssisRecentLimits.maxProjectCount).optional()
}).strict()

/** ssis-recent.json, strict: anything else is quarantined rather than overwritten. */
export const ssisRecentFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(ssisRecentEntrySchema).max(ssisRecentLimits.entries)
}).strict()

export type SsisRecentEntry = z.infer<typeof ssisRecentEntrySchema>
export type SsisRecentFile = z.infer<typeof ssisRecentFileSchema>

/** One recent SSIS item as exposed to the renderer: `id` is an opaque process-local UUID never persisted to disk. */
export interface SsisRecentItem {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: SsisRecentKind
  readonly openedAt: string
  readonly pinned: boolean
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface AddSsisRecentEntry {
  readonly path: string
  readonly kind: SsisRecentKind
  readonly pinned?: boolean
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface SsisRecentStoreOptions {
  readonly platform?: NodeJS.Platform
  readonly now?: () => Date
  /** Packaged smoke profile (`smokeDebuggingProfile`); when non-null, `profilePathsRefused` prevents disk reads/writes. */
  readonly smokeProfile?: string | null
  /** Explicit override for `profilePathsRefused(smokeProfile)`. */
  readonly pathsRefused?: boolean
}

function capEntries(entries: readonly SsisRecentEntry[], limit: number): SsisRecentEntry[] {
  if (entries.length <= limit) return [...entries]
  const pinned = entries.filter(entry => entry.pinned)
  const unpinned = entries.filter(entry => !entry.pinned)
  const keptPinned = pinned.slice(0, limit)
  const keptUnpinned = unpinned.slice(0, Math.max(0, limit - keptPinned.length))
  return entries.filter(entry => keptPinned.includes(entry) || keptUnpinned.includes(entry))
}

/**
 * `<userData>/ssis-recent.json`: recent SSIS solutions (`.sln`/`.slnx`), projects (`.dtproj`), and standalone packages
 * (`.dtsx`), most recent first with pinned items ordered ahead of unpinned items in `list()`. Reads and writes run
 * serially via atomic temp-file replacement (`json-file.ts`); corrupt or schema-invalid files are quarantined and never
 * silently overwritten; unreadable files (permissions, directory at path) stay read-only in memory for the session; and
 * `profilePathsRefused(smokeProfile)` keeps smoke runs from reading or writing profile paths.
 */
export class SsisRecentStore {
  private queue: Promise<void> = Promise.resolve()
  private loading?: Promise<void>
  private entries: SsisRecentEntry[] = []
  private unreadable = false
  private readonly ids = new Map<string, string>()
  private readonly paths = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  private readonly refused: boolean

  constructor(private readonly path: string, private readonly options: SsisRecentStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
  }

  private get platform(): NodeJS.Platform { return this.options.platform ?? process.platform }

  private serial(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => {})
    return next
  }

  /** Reads `ssis-recent.json` once; later calls share that read. */
  load(): Promise<void> {
    this.loading ??= this.serial(async () => {
      if (this.refused) { this.unreadable = true; return }
      let read
      try { read = await readJsonFile(this.path, ssisRecentLimits.fileBytes) }
      catch { this.unreadable = true; return }
      if (read.kind === 'missing') return
      const parsed = read.kind === 'ok' ? ssisRecentFileSchema.safeParse(read.value) : undefined
      if (parsed?.success) { this.entries = this.unique(parsed.data.entries); this.changed(); return }
      await quarantine(this.path).catch(() => { this.unreadable = true })
    })
    return this.loading
  }

  /** Recent entries, pinned first then most recently opened, with process-local opaque UUIDs. */
  list(count: number = ssisRecentLimits.entries): SsisRecentItem[] {
    const limit = Number.isFinite(count) ? Math.max(0, Math.min(Math.trunc(count), ssisRecentLimits.entries)) : ssisRecentLimits.entries
    const ordered = [...this.entries.filter(entry => entry.pinned), ...this.entries.filter(entry => !entry.pinned)]
    return ordered.slice(0, limit).map(entry => ({
      id: this.idOf(entry.path),
      name: (this.platform === 'win32' ? win32.basename : posix.basename)(entry.path).slice(0, ssisRecentLimits.nameChars),
      path: entry.path,
      kind: entry.kind,
      openedAt: entry.openedAt,
      pinned: !!entry.pinned,
      ...entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {},
      ...entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {}
    }))
  }

  /** Resolves an opaque `id` to its path only while that entry remains in the list. */
  pathOf(id: string): string | undefined {
    const path = this.paths.get(id)
    if (path === undefined) return undefined
    const match = this.entries.find(entry => samePath(entry.path, path, this.platform))
    return match?.path
  }

  /** Records an opened SSIS solution, project, or standalone package at the front of the list. */
  add(input: AddSsisRecentEntry): Promise<void> {
    if (!input.path || input.path.length > ssisRecentLimits.pathChars) return Promise.resolve()
    const targetSqlVersion = input.targetSqlVersion?.trim().slice(0, ssisRecentLimits.targetSqlChars) || undefined
    const projectCount = input.projectCount !== undefined && Number.isInteger(input.projectCount) && input.projectCount >= 0 && input.projectCount <= ssisRecentLimits.maxProjectCount
      ? input.projectCount : undefined
    return this.update(entries => {
      const existing = entries.find(entry => samePath(entry.path, input.path, this.platform))
      const pinned = input.pinned ?? existing?.pinned ?? false
      const next: SsisRecentEntry = {
        path: input.path,
        kind: input.kind,
        openedAt: (this.options.now?.() ?? new Date()).toISOString(),
        ...pinned ? { pinned: true } : {},
        ...targetSqlVersion ? { targetSqlVersion } : {},
        ...projectCount !== undefined ? { projectCount } : {}
      }
      return [next, ...entries.filter(entry => !samePath(entry.path, input.path, this.platform))]
    })
  }

  /** Pins or unpins an entry by opaque id. */
  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.update(entries => {
      const path = this.pathOf(id)
      if (path === undefined) return undefined
      return entries.map(entry => {
        if (!samePath(entry.path, path, this.platform)) return entry
        if (pinned) return { ...entry, pinned: true }
        const { pinned: _removed, ...rest } = entry
        return rest
      })
    })
  }

  /** Removes an entry by opaque id. */
  remove(id: string): Promise<void> {
    return this.update(entries => {
      const path = this.pathOf(id)
      if (path === undefined) return undefined
      return entries.filter(entry => !samePath(entry.path, path, this.platform))
    })
  }

  /** Clears recent entries (optionally retaining pinned entries). */
  clear(options: { readonly keepPinned?: boolean } = {}): Promise<void> {
    return this.update(entries => options.keepPinned ? entries.filter(entry => entry.pinned) : [])
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private async update(change: (entries: SsisRecentEntry[]) => SsisRecentEntry[] | undefined): Promise<void> {
    await this.load()
    return this.serial(async () => {
      const next = change(this.entries)
      if (next === undefined) return
      this.entries = capEntries(next, ssisRecentLimits.entries)
      this.changed()
      if (this.unreadable) return
      const file: SsisRecentFile = { version: 1, entries: this.entries }
      await writeJsonAtomic(this.path, file, ssisRecentLimits.fileBytes, 'The SSIS recent list is too large.')
    })
  }

  private unique(entries: readonly SsisRecentEntry[]): SsisRecentEntry[] {
    return entries.filter((entry, index) => entries.findIndex(other => samePath(other.path, entry.path, this.platform)) === index)
  }

  private idOf(path: string): string {
    const key = this.platform === 'win32' ? path.toLowerCase() : path
    let id = this.ids.get(key)
    if (!id) { id = randomUUID(); this.ids.set(key, id) }
    this.paths.set(id, path)
    return id
  }

  private changed(): void { for (const listener of [...this.listeners]) listener() }
}
