import { lstat, readlink, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { type SqlTrustedFolderEntry } from '../shared/formatting/folder-config'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'
import {
  isRootedSyntax,
  nativeRealpath,
  normalizeCanonicalComparison,
  trimTrailingSeparator,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath,
  type SsisPathGuardDeps
} from './ssis-workspace-registry'

const trustFileLimit = 512 * 1024
const maxTrustedFolders = 500
const maxPathChars = 4096

const trustedFolderEntrySchema = z.object({
  canonicalRoot: z.string().min(1).max(maxPathChars),
  trustedAt: z.iso.datetime().max(40)
}).strict()

export const sqlFormatTrustFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(trustedFolderEntrySchema).max(maxTrustedFolders)
}).strict()

type TrustFile = z.infer<typeof sqlFormatTrustFileSchema>

export interface SqlFormatPathGuardDeps extends SsisPathGuardDeps {
  readonly statMode?: (path: string) => Promise<{ isDirectory(): boolean; mode: number }>
  readonly tmpdir?: () => string
  /** Test-only opt-out for hardcoded POSIX `/tmp` & `/var/tmp` blocks so sandboxes under `/tmp` pass on Linux CI; never passed in production. */
  readonly includeDefaultPosixTempRoots?: boolean
}

export interface SqlFormatTrustStoreOptions extends SqlFormatPathGuardDeps {
  readonly now?: () => Date
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
}

export class SqlFormatPathViolationError extends Error {
  readonly code = 'SQL_FORMAT_PATH_VIOLATION' as const
  constructor(message: string) {
    super(message)
    this.name = 'SqlFormatPathViolationError'
  }
}

/**
 * Resolves the canonical set of unsafe temp roots (`os.tmpdir()` + its realpath + POSIX `/tmp` & `/var/tmp`).
 * Callers performing multi-level directory walks should hoist this once outside the loop.
 */
export async function resolveUnsafeTempRoots(deps: SqlFormatPathGuardDeps = {}): Promise<ReadonlySet<string>> {
  const platform = deps.platform ?? process.platform
  const getTmp = deps.tmpdir ?? tmpdir
  const rp = deps.realpath ?? nativeRealpath
  const candidates = new Set<string>()
  const rawTmp = getTmp()
  if (rawTmp) {
    candidates.add(normalizeCanonicalComparison(rawTmp, platform))
    try {
      const realTmp = await rp(rawTmp)
      candidates.add(normalizeCanonicalComparison(realTmp, platform))
    } catch {
      // Ignore if tmpdir cannot be resolved; raw check still applies.
    }
  }
  if (platform !== 'win32' && deps.includeDefaultPosixTempRoots !== false) {
    candidates.add('/tmp')
    candidates.add('/private/tmp')
    candidates.add('/var/tmp')
    candidates.add('/private/var/tmp')
  }
  return candidates
}

/**
 * Checks whether a canonical directory is a world-writable sticky directory (`/tmp`, `/var/tmp` on POSIX)
 * or the OS temporary directory (`os.tmpdir()` on Windows/POSIX), or inside it.
 */
export async function isUnsafeTempOrStickyDirectory(
  canonicalDir: string,
  deps: SqlFormatPathGuardDeps = {},
  precomputedUnsafeRoots?: ReadonlySet<string>
): Promise<boolean> {
  const platform = deps.platform ?? process.platform
  const statMode = deps.statMode ?? (p => stat(p))

  // 1. Check POSIX world-writable bit (mode & 0o0002 !== 0 — rejects /tmp, /var/tmp, and any world-writable dir).
  if (platform !== 'win32') {
    try {
      const info = await statMode(canonicalDir)
      if ((info.mode & 0o0002) !== 0) return true
    } catch {
      return true
    }
  }

  // 2. Check against os.tmpdir() and its canonical realpath on ALL platforms (including Windows).
  const dirKey = normalizeCanonicalComparison(canonicalDir, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  const candidates = precomputedUnsafeRoots ?? await resolveUnsafeTempRoots(deps)

  for (const unsafeRoot of candidates) {
    if (!unsafeRoot) continue
    const prefix = unsafeRoot.endsWith(sep) ? unsafeRoot : unsafeRoot + sep
    if (dirKey === unsafeRoot || dirKey.startsWith(prefix)) return true
  }
  return false
}

/**
 * Validates and canonicalizes an existing local directory for SQL formatting folder trust:
 * - Refuses UNC shares, NT/Win32 device prefixes, drive-relative paths, NTFS ADS, and `..`
 * - Walks every symlink/junction prefix via `lstat`/`readlink` BEFORE calling `nativeRealpath`
 *   so NTFS junctions to `\\attacker\share` never trigger outbound SMB/NTLM resolution
 * - Expands Windows 8.3 short names via `nativeRealpath`
 * - Rejects world-writable sticky directories (`/tmp`) and `os.tmpdir()`
 */
export async function canonicalizeSqlFormatDirectory(
  dirPath: string,
  deps: SqlFormatPathGuardDeps = {}
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const rp = deps.realpath ?? nativeRealpath
  const st = deps.statMode ?? deps.stat ?? (p => stat(p))

  validateRawPathSyntax(dirPath, true, platform)
  if (!isRootedSyntax(dirPath, platform) && !isAbsolute(dirPath)) {
    throw new SqlFormatPathViolationError('Folder path must be absolute.')
  }

  // CRITICAL: verify every prefix symlink/junction BEFORE nativeRealpath.
  await verifyNoUnsafeSymlinksBeforeRealpath(dirPath, {
    platform,
    lstat: deps.lstat ?? (p => lstat(p)),
    readlink: deps.readlink ?? (p => readlink(p))
  })

  let canonical: string
  try {
    canonical = await rp(dirPath)
  } catch {
    throw new SqlFormatPathViolationError('Folder does not exist or could not be canonicalized.')
  }

  validateRawPathSyntax(canonical, true, platform)
  let info: { isDirectory(): boolean }
  try {
    info = await st(canonical)
  } catch {
    throw new SqlFormatPathViolationError('Folder could not be inspected.')
  }
  if (!info.isDirectory()) {
    throw new SqlFormatPathViolationError('Target path must be a directory.')
  }

  const trimmed = trimTrailingSeparator(canonical, platform)
  if (await isUnsafeTempOrStickyDirectory(trimmed, deps)) {
    throw new SqlFormatPathViolationError('Temporary and world-writable directories cannot be trusted for .varia-format.json.')
  }
  return trimmed
}

/**
 * Dedicated `<userData>/sql-format-trust.json` trust store for `.varia-format.json` folder configs.
 * - Explicitly separate from SSIS Studio's `SsisWorkspaceTrustStore`.
 * - Defaults every folder to untrusted; untrusted folders ignore `.varia-format.json` ONLY
 *   (never blocking Rewrite rules on the user's own profiles).
 * - Honors `profilePathsRefused(smokeProfile)` so packaged smoke runs neither read planted trust
 *   entries nor persist trust changes to disk.
 * - Corrupt or schema-invalid files are quarantined rather than overwritten.
 */
export class SqlFormatTrustStore {
  private queue: Promise<void> = Promise.resolve()
  private loading?: Promise<void>
  private entries: SqlTrustedFolderEntry[] = []
  private unreadable = false
  private _generation = 0
  private readonly refused: boolean
  private readonly deps: SqlFormatPathGuardDeps

  get generation(): number { return this._generation }

  constructor(private readonly filePath: string, private readonly options: SqlFormatTrustStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
    this.deps = {
      platform: options.platform,
      realpath: options.realpath,
      lstat: options.lstat,
      stat: options.stat,
      statMode: options.statMode,
      readlink: options.readlink,
      tmpdir: options.tmpdir,
      includeDefaultPosixTempRoots: options.includeDefaultPosixTempRoots
    }
  }

  private get platform(): NodeJS.Platform { return this.deps.platform ?? process.platform }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  load(): Promise<void> {
    this.loading ??= this.serial(async () => {
      if (this.refused) {
        this.unreadable = true
        return
      }
      let read
      try { read = await readJsonFile(this.filePath, trustFileLimit) }
      catch { this.unreadable = true; return }
      if (read.kind === 'missing') return
      const parsed = read.kind === 'ok' ? sqlFormatTrustFileSchema.safeParse(read.value) : undefined
      if (parsed?.success) {
        this.entries = this.dedupe(parsed.data.entries)
        return
      }
      await quarantine(this.filePath).catch(() => { this.unreadable = true })
    })
    return this.loading
  }

  /** Exact canonical-directory match ONLY (after hardened pre-realpath symlink & tmpdir checks). */
  async isTrusted(dirPath: string): Promise<boolean> {
    await this.load()
    if (this.refused) return false
    let canonical: string
    try {
      canonical = await canonicalizeSqlFormatDirectory(dirPath, this.deps)
    } catch {
      return false
    }
    const targetKey = normalizeCanonicalComparison(canonical, this.platform)
    return this.entries.some(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) === targetKey)
  }

  /** Explicitly marks the canonical directory as trusted for `.varia-format.json`. */
  async trust(dirPath: string): Promise<string> {
    if (this.refused) {
      throw new Error('SQL folder trust changes are disabled in smoke profile mode.')
    }
    const canonical = await canonicalizeSqlFormatDirectory(dirPath, this.deps)
    await this.load()
    await this.serial(async () => {
      if (this.unreadable) {
        throw new Error('SQL folder trust store could not be read safely; refusing to overwrite.')
      }
      const targetKey = normalizeCanonicalComparison(canonical, this.platform)
      const now = (this.options.now?.() ?? new Date()).toISOString()
      const filtered = this.entries.filter(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) !== targetKey)
      const nextEntries = [{ canonicalRoot: canonical, trustedAt: now }, ...filtered].slice(0, maxTrustedFolders)
      const payload: TrustFile = { version: 1, entries: nextEntries }
      await writeJsonAtomic(this.filePath, payload, trustFileLimit, 'Too many trusted SQL formatting folders.')
      this.entries = nextEntries
      this._generation++
    })
    return canonical
  }

  /** Revokes trust for a stored canonical directory without touching arbitrary unvalidated filesystem paths. */
  async revoke(canonicalRoot: string): Promise<boolean> {
    if (this.refused) return false
    await this.load()
    return this.serial(async () => {
      if (this.unreadable) {
        throw new Error('SQL folder trust store could not be read safely; refusing to modify.')
      }
      const targetKey = normalizeCanonicalComparison(canonicalRoot, this.platform)
      const next = this.entries.filter(entry => normalizeCanonicalComparison(entry.canonicalRoot, this.platform) !== targetKey)
      if (next.length === this.entries.length) return false
      const payload: TrustFile = { version: 1, entries: next }
      await writeJsonAtomic(this.filePath, payload, trustFileLimit, 'Too many trusted SQL formatting folders.')
      this.entries = next
      this._generation++
      return true
    })
  }

  async list(): Promise<readonly SqlTrustedFolderEntry[]> {
    await this.load()
    if (this.refused) return []
    return this.entries.map(entry => ({ ...entry }))
  }

  private dedupe(entries: readonly SqlTrustedFolderEntry[]): SqlTrustedFolderEntry[] {
    const seen = new Set<string>()
    const result: SqlTrustedFolderEntry[] = []
    for (const entry of entries) {
      const key = normalizeCanonicalComparison(entry.canonicalRoot, this.platform)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(entry)
    }
    return result
  }
}
