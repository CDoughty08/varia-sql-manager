import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { z } from 'zod'
import { ssisPortabilityLimits } from '../shared/ssis-studio/portability'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'
import { samePath } from './sql-files'

export const ssisRecentKinds = ['sln', 'slnx', 'dtproj', 'dtsx'] as const
export type SsisRecentKind = typeof ssisRecentKinds[number]

export const ssisSolutionColorRegex = /^#[0-9a-fA-F]{6}$/

export const ssisRecentLimits = {
  maxFavorites: 100,
  maxRecent: 50,
  entries: 150,
  fileBytes: 1024 * 1024,
  pathChars: 4096,
  nameChars: 260,
  aliasChars: 64,
  openedAtChars: 40,
  targetSqlChars: 32,
  maxProjectCount: 1000
} as const

const aliasSchema = z.string()
  .max(256)
  .trim()
  .min(1)
  .max(ssisRecentLimits.aliasChars)
  .refine(v => !/[\x00-\x1f\x7f]/.test(v), 'Alias contains forbidden control characters.')

const colorSchema = z.string()
  .max(7)
  .regex(ssisSolutionColorRegex, 'Color must be a #rrggbb hex string.')
  .transform(v => v.toLowerCase())

const ssisRecentEntryV1Schema = z.object({
  path: z.string().min(1).max(ssisRecentLimits.pathChars),
  kind: z.enum(ssisRecentKinds),
  openedAt: z.iso.datetime().max(ssisRecentLimits.openedAtChars),
  pinned: z.boolean().optional(),
  targetSqlVersion: z.string().min(1).max(ssisRecentLimits.targetSqlChars).optional(),
  projectCount: z.number().int().min(0).max(ssisRecentLimits.maxProjectCount).optional()
}).strict()

export const ssisRecentEntrySchema = z.object({
  path: z.string().min(1).max(ssisRecentLimits.pathChars),
  kind: z.enum(ssisRecentKinds),
  openedAt: z.iso.datetime().max(ssisRecentLimits.openedAtChars),
  favorite: z.boolean().optional(),
  executionTargetId: z.string().min(1).max(ssisPortabilityLimits.maxTargetIdChars).optional(),
  alias: aliasSchema.optional(),
  color: colorSchema.optional(),
  targetSqlVersion: z.string().min(1).max(ssisRecentLimits.targetSqlChars).optional(),
  projectCount: z.number().int().min(0).max(ssisRecentLimits.maxProjectCount).optional()
}).strict()

const ssisRecentFileV1Schema = z.object({
  version: z.literal(1),
  entries: z.array(ssisRecentEntryV1Schema).max(ssisRecentLimits.maxRecent)
}).strict().transform((file): SsisRecentFile => ({
  version: 2,
  entries: file.entries.map(entry => {
    const { pinned, ...rest } = entry
    return {
      ...rest,
      ...(pinned ? { favorite: true } : {})
    }
  })
}))

const ssisRecentFileV2Schema = z.object({
  version: z.literal(2),
  entries: z.array(ssisRecentEntrySchema).max(ssisRecentLimits.entries)
}).strict()

/** ssis-recent.json v2 (auto-migrating v1 losslessly); anything else is quarantined rather than overwritten. */
export const ssisRecentFileSchema = z.union([ssisRecentFileV2Schema, ssisRecentFileV1Schema])

export type SsisRecentEntry = z.infer<typeof ssisRecentEntrySchema>
export type SsisRecentFile = z.infer<typeof ssisRecentFileV2Schema>

/** One recent/favorite SSIS item as exposed to the renderer: `id` is an opaque process-local UUID never persisted to disk. */
export interface SsisRecentItem {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: SsisRecentKind
  readonly openedAt: string
  readonly pinned: boolean
  readonly favorite: boolean
  readonly alias?: string
  readonly color?: string
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface AddSsisRecentEntry {
  readonly path: string
  readonly kind: SsisRecentKind
  readonly pinned?: boolean
  readonly favorite?: boolean
  readonly alias?: string
  readonly color?: string
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface UpdateSsisRecentMeta {
  readonly alias?: string | null
  readonly color?: string | null
  readonly favorite?: boolean
}

export interface SsisRecentStoreOptions {
  readonly platform?: NodeJS.Platform
  readonly now?: () => Date
  /** Packaged smoke profile (`smokeDebuggingProfile`); when non-null, `profilePathsRefused` prevents disk reads/writes. */
  readonly smokeProfile?: string | null
  /** Explicit override for `profilePathsRefused(smokeProfile)`. */
  readonly pathsRefused?: boolean
}

export function normalizeSsisSolutionAlias(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Solution alias contains forbidden control characters.')
  }
  if (trimmed.length > ssisRecentLimits.aliasChars) {
    throw new Error(`Solution alias must be at most ${ssisRecentLimits.aliasChars} characters.`)
  }
  return trimmed
}

export function normalizeSsisSolutionColor(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!ssisSolutionColorRegex.test(trimmed)) {
    throw new Error('Solution color must be a #rrggbb hex string.')
  }
  return trimmed.toLowerCase()
}

function capEntries(entries: readonly SsisRecentEntry[]): SsisRecentEntry[] {
  const favorites: SsisRecentEntry[] = []
  const recent: SsisRecentEntry[] = []
  for (const entry of entries) {
    if (entry.favorite) {
      if (favorites.length < ssisRecentLimits.maxFavorites) favorites.push(entry)
    } else if (recent.length < ssisRecentLimits.maxRecent) {
      recent.push(entry)
    }
  }
  const kept = new Set<SsisRecentEntry>([...favorites, ...recent])
  return entries.filter(entry => kept.has(entry))
}

/**
 * `<userData>/ssis-recent.json` (version 2): recent & favorite SSIS solutions (`.sln`/`.slnx`), projects (`.dtproj`),
 * and standalone packages (`.dtsx`), with independent caps (`100` favorites + `50` recent = `150` total), optional
 * root presentation metadata (`alias`, `color`, `favorite`) and execution target, lossless v1→v2 auto-migration (`pinned` → `favorite`),
 * atomic temp-file replacement (`json-file.ts`), quarantine on corruption, and `profilePathsRefused(smokeProfile)`.
 */
export class SsisRecentStore {
  private queue: Promise<void> = Promise.resolve()
  private loading?: Promise<void>
  private entries: SsisRecentEntry[] = []
  private readonly pendingTargets = new Map<string, { readonly targetId?: string }>()
  private unreadable = false
  private readonly ids = new Map<string, string>()
  private readonly paths = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  private readonly refused: boolean

  constructor(private readonly path: string, private readonly options: SsisRecentStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
  }

  private get platform(): NodeJS.Platform { return this.options.platform ?? process.platform }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  /** Reads `ssis-recent.json` once; later calls share that read. Auto-migrates v1 files losslessly in memory. */
  load(): Promise<void> {
    this.loading ??= this.serial(async () => {
      if (this.refused) { this.unreadable = true; return }
      let read
      try { read = await readJsonFile(this.path, ssisRecentLimits.fileBytes) }
      catch { this.unreadable = true; return }
      if (read.kind === 'missing') return
      const parsed = read.kind === 'ok' ? ssisRecentFileSchema.safeParse(read.value) : undefined
      if (read.kind === 'ok' && parsed?.success) {
        this.entries = capEntries(this.unique(parsed.data.entries))
        this.changed()
        const rawVersion = typeof read.value === 'object' && read.value !== null && 'version' in read.value
          ? (read.value as { readonly version?: unknown }).version
          : undefined
        if (rawVersion === 1) {
          const file: SsisRecentFile = { version: 2, entries: this.entries }
          await writeJsonAtomic(this.path, file, ssisRecentLimits.fileBytes, 'The SSIS recent list is too large.').catch(() => {})
        }
        return
      }
      await quarantine(this.path).catch(() => { this.unreadable = true })
    })
    return this.loading
  }

  /** Recent & favorite entries, favorites first then most recently opened, with process-local opaque UUIDs. */
  list(count: number = ssisRecentLimits.entries): SsisRecentItem[] {
    const limit = Number.isFinite(count) ? Math.max(0, Math.min(Math.trunc(count), ssisRecentLimits.entries)) : ssisRecentLimits.entries
    const ordered = [...this.entries.filter(entry => entry.favorite), ...this.entries.filter(entry => !entry.favorite)]
    return ordered.slice(0, limit).map(entry => this.toItem(entry))
  }

  /** Looks up an entry by canonical path (case-insensitive on Windows). */
  findByPath(targetPath: string): SsisRecentItem | undefined {
    const match = this.entries.find(entry => samePath(entry.path, targetPath, this.platform))
    return match ? this.toItem(match) : undefined
  }

  /** Target choices stay in the local profile. The renderer never supplies the canonical solution path. */
  executionTarget(path: string): string | undefined {
    // A fast switch away and back can precede a queued recent-list write.
    const pending = this.pendingTargets.get(this.pathKey(path))
    if (pending) return pending.targetId
    return this.entries.find(entry => samePath(entry.path, path, this.platform))?.executionTargetId
  }

  async setExecutionTarget(path: string, executionTargetId: string | undefined): Promise<void> {
    const kind = ssisRecentKinds.find(kind => path.toLowerCase().endsWith('.' + kind))
    if (!kind || path.length > ssisRecentLimits.pathChars) return
    const pending = { targetId: executionTargetId }
    const key = this.pathKey(path)
    this.pendingTargets.set(key, pending)
    try {
      await this.update(entries => {
        const existing = entries.find(entry => samePath(entry.path, path, this.platform))
        if (existing) return entries.map(entry => entry === existing ? { ...entry, executionTargetId } : entry)
        if (!executionTargetId) return undefined
        const openedAt = (this.options.now?.() ?? new Date()).toISOString()
        return [{ path, kind, executionTargetId, openedAt }, ...entries]
      })
    } finally {
      if (this.pendingTargets.get(key) === pending) this.pendingTargets.delete(key)
    }
  }

  /** Resolves an opaque `id` to its path only while that entry remains in the list. */
  pathOf(id: string): string | undefined {
    const path = this.paths.get(id)
    if (path === undefined) return undefined
    const match = this.entries.find(entry => samePath(entry.path, path, this.platform))
    return match?.path
  }

  /** Records an opened SSIS solution, project, or standalone package at the front while preserving presentation metadata. */
  add(input: AddSsisRecentEntry): Promise<void> {
    if (!input.path || input.path.length > ssisRecentLimits.pathChars) return Promise.resolve()
    const targetSqlVersion = input.targetSqlVersion?.trim().slice(0, ssisRecentLimits.targetSqlChars) || undefined
    const projectCount = input.projectCount !== undefined && Number.isInteger(input.projectCount) && input.projectCount >= 0 && input.projectCount <= ssisRecentLimits.maxProjectCount
      ? input.projectCount : undefined
    const explicitAlias = input.alias !== undefined ? normalizeSsisSolutionAlias(input.alias) : undefined
    const explicitColor = input.color !== undefined ? normalizeSsisSolutionColor(input.color) : undefined
    return this.update(entries => {
      const existing = entries.find(entry => samePath(entry.path, input.path, this.platform))
      const favorite = input.favorite ?? input.pinned ?? existing?.favorite ?? false
      const alias = input.alias !== undefined ? explicitAlias : existing?.alias
      const color = input.color !== undefined ? explicitColor : existing?.color
      const next: SsisRecentEntry = {
        path: input.path,
        kind: input.kind,
        openedAt: (this.options.now?.() ?? new Date()).toISOString(),
        ...(favorite ? { favorite: true } : {}),
        ...(alias ? { alias } : {}),
        ...(color ? { color } : {}),
        ...(existing?.executionTargetId ? { executionTargetId: existing.executionTargetId } : {}),
        ...(targetSqlVersion ? { targetSqlVersion } : {}),
        ...(projectCount !== undefined ? { projectCount } : {})
      }
      return [next, ...entries.filter(entry => !samePath(entry.path, input.path, this.platform))]
    })
  }

  /** Sets favorite/pinned status for an entry by opaque id. */
  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.setFavorite(id, pinned)
  }

  /** Marks or unmarks an entry as a favorite by opaque id. */
  setFavorite(id: string, favorite: boolean): Promise<void> {
    return this.update(entries => {
      const path = this.pathOf(id)
      if (path === undefined) return undefined
      const match = entries.find(entry => samePath(entry.path, path, this.platform))
      if (!match) return undefined
      const wasFavorite = !!match.favorite
      if (favorite && !wasFavorite && entries.filter(e => e.favorite).length >= ssisRecentLimits.maxFavorites) {
        throw new Error(`At most ${ssisRecentLimits.maxFavorites} favorite SSIS solutions can be saved. Unfavorite one before adding another.`)
      }
      const updated: SsisRecentEntry = favorite
        ? { ...match, favorite: true }
        : (() => { const { favorite: _removed, ...rest } = match; return rest })()
      if (favorite !== wasFavorite) {
        return [updated, ...entries.filter(entry => !samePath(entry.path, path, this.platform))]
      }
      return entries.map(entry => samePath(entry.path, path, this.platform) ? updated : entry)
    })
  }

  /** Updates presentation metadata (`alias`, `color`, `favorite`) on an existing entry by opaque id. */
  async updateMeta(id: string, patch: UpdateSsisRecentMeta): Promise<SsisRecentItem | undefined> {
    const nextAlias = patch.alias !== undefined ? normalizeSsisSolutionAlias(patch.alias) : undefined
    const nextColor = patch.color !== undefined ? normalizeSsisSolutionColor(patch.color) : undefined
    let updatedPath: string | undefined
    await this.update(entries => {
      const path = this.pathOf(id)
      if (path === undefined) return undefined
      const match = entries.find(entry => samePath(entry.path, path, this.platform))
      if (!match) return undefined
      const wasFavorite = !!match.favorite
      const willFavorite = patch.favorite !== undefined ? patch.favorite : wasFavorite
      if (willFavorite && !wasFavorite && entries.filter(e => e.favorite).length >= ssisRecentLimits.maxFavorites) {
        throw new Error(`At most ${ssisRecentLimits.maxFavorites} favorite SSIS solutions can be saved. Unfavorite one before adding another.`)
      }
      updatedPath = path
      const updated = this.applyMetaPatch(match, patch, nextAlias, nextColor)
      if (willFavorite !== wasFavorite) {
        return [updated, ...entries.filter(entry => !samePath(entry.path, path, this.platform))]
      }
      return entries.map(entry => samePath(entry.path, path, this.platform) ? updated : entry)
    })
    return updatedPath ? this.findByPath(updatedPath) : undefined
  }

  /** Updates presentation metadata by canonical path, upserting a new entry if the open solution is not yet in the store. */
  async upsertMetaByPath(
    entryInfo: {
      readonly path: string
      readonly kind: SsisRecentKind
      readonly targetSqlVersion?: string
      readonly projectCount?: number
    },
    patch: UpdateSsisRecentMeta
  ): Promise<SsisRecentItem | undefined> {
    if (!entryInfo.path || entryInfo.path.length > ssisRecentLimits.pathChars) return undefined
    const nextAlias = patch.alias !== undefined ? normalizeSsisSolutionAlias(patch.alias) : undefined
    const nextColor = patch.color !== undefined ? normalizeSsisSolutionColor(patch.color) : undefined
    const targetSqlVersion = entryInfo.targetSqlVersion?.trim().slice(0, ssisRecentLimits.targetSqlChars) || undefined
    const projectCount = entryInfo.projectCount !== undefined && Number.isInteger(entryInfo.projectCount) && entryInfo.projectCount >= 0 && entryInfo.projectCount <= ssisRecentLimits.maxProjectCount
      ? entryInfo.projectCount : undefined
    await this.update(entries => {
      const existing = entries.find(entry => samePath(entry.path, entryInfo.path, this.platform))
      if (existing) {
        const wasFavorite = !!existing.favorite
        const willFavorite = patch.favorite !== undefined ? patch.favorite : wasFavorite
        if (willFavorite && !wasFavorite && entries.filter(e => e.favorite).length >= ssisRecentLimits.maxFavorites) {
          throw new Error(`At most ${ssisRecentLimits.maxFavorites} favorite SSIS solutions can be saved. Unfavorite one before adding another.`)
        }
        const updated = this.applyMetaPatch(existing, patch, nextAlias, nextColor)
        if (willFavorite !== wasFavorite) {
          return [updated, ...entries.filter(entry => !samePath(entry.path, entryInfo.path, this.platform))]
        }
        return entries.map(entry => samePath(entry.path, entryInfo.path, this.platform) ? updated : entry)
      }
      if (patch.favorite && entries.filter(e => e.favorite).length >= ssisRecentLimits.maxFavorites) {
        throw new Error(`At most ${ssisRecentLimits.maxFavorites} favorite SSIS solutions can be saved. Unfavorite one before adding another.`)
      }
      const created: SsisRecentEntry = {
        path: entryInfo.path,
        kind: entryInfo.kind,
        openedAt: (this.options.now?.() ?? new Date()).toISOString(),
        ...(patch.favorite ? { favorite: true } : {}),
        ...(nextAlias ? { alias: nextAlias } : {}),
        ...(nextColor ? { color: nextColor } : {}),
        ...(targetSqlVersion ? { targetSqlVersion } : {}),
        ...(projectCount !== undefined ? { projectCount } : {})
      }
      return [created, ...entries]
    })
    return this.findByPath(entryInfo.path)
  }

  /** Removes a non-favorited entry by opaque id. Favorited entries are protected until explicitly unfavorited. */
  remove(id: string): Promise<void> {
    return this.update(entries => {
      const path = this.pathOf(id)
      if (path === undefined) return undefined
      const match = entries.find(entry => samePath(entry.path, path, this.platform))
      if (!match || match.favorite) return undefined
      return entries.filter(entry => !samePath(entry.path, path, this.platform))
    })
  }

  /** Clears recent entries (optionally retaining favorited/pinned entries). */
  clear(options: { readonly keepPinned?: boolean; readonly keepFavorites?: boolean } = {}): Promise<void> {
    const keepFavorites = options.keepFavorites ?? options.keepPinned ?? false
    return this.update(entries => keepFavorites ? entries.filter(entry => entry.favorite) : [])
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private applyMetaPatch(
    entry: SsisRecentEntry,
    patch: UpdateSsisRecentMeta,
    nextAlias: string | undefined,
    nextColor: string | undefined
  ): SsisRecentEntry {
    const favorite = patch.favorite !== undefined ? patch.favorite : !!entry.favorite
    const alias = patch.alias !== undefined ? nextAlias : entry.alias
    const color = patch.color !== undefined ? nextColor : entry.color
    return {
      path: entry.path,
      kind: entry.kind,
      openedAt: entry.openedAt,
      ...(favorite ? { favorite: true } : {}),
      ...(alias ? { alias } : {}),
      ...(color ? { color } : {}),
      ...(entry.executionTargetId ? { executionTargetId: entry.executionTargetId } : {}),
      ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
      ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
    }
  }

  private toItem(entry: SsisRecentEntry): SsisRecentItem {
    const favorite = !!entry.favorite
    return {
      id: this.idOf(entry.path),
      name: (this.platform === 'win32' ? win32.basename : posix.basename)(entry.path).slice(0, ssisRecentLimits.nameChars),
      path: entry.path,
      kind: entry.kind,
      openedAt: entry.openedAt,
      pinned: favorite,
      favorite,
      ...(entry.alias ? { alias: entry.alias } : {}),
      ...(entry.color ? { color: entry.color } : {}),
      ...(entry.targetSqlVersion ? { targetSqlVersion: entry.targetSqlVersion } : {}),
      ...(entry.projectCount !== undefined ? { projectCount: entry.projectCount } : {})
    }
  }

  private async update(change: (entries: SsisRecentEntry[]) => SsisRecentEntry[] | undefined): Promise<void> {
    await this.load()
    return this.serial(async () => {
      const next = change(this.entries)
      if (next === undefined) return
      this.entries = capEntries(next)
      this.changed()
      if (this.unreadable) return
      const file: SsisRecentFile = { version: 2, entries: this.entries }
      await writeJsonAtomic(this.path, file, ssisRecentLimits.fileBytes, 'The SSIS recent list is too large.')
    })
  }

  private unique(entries: readonly SsisRecentEntry[]): SsisRecentEntry[] {
    return entries.filter((entry, index) => entries.findIndex(other => samePath(other.path, entry.path, this.platform)) === index)
  }

  private pathKey(path: string): string {
    return this.platform === 'win32' ? path.toLowerCase() : path
  }

  private idOf(path: string): string {
    const key = this.pathKey(path)
    let id = this.ids.get(key)
    if (!id) { id = randomUUID(); this.ids.set(key, id) }
    this.paths.set(id, path)
    return id
  }

  private changed(): void { for (const listener of [...this.listeners]) listener() }
}
