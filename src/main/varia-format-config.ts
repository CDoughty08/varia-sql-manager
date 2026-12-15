import type { BigIntStats } from 'node:fs'
import { lstat, readlink, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, posix, win32 } from 'node:path'
import { CURRENT_FORMAT_SCHEMA_VERSION, formatProfileLimits } from '../shared/formatting/schema'
import {
  findForbiddenBehaviorKey,
  VARIA_FORMAT_CONFIG_FILENAME,
  VARIA_FORMAT_CONFIG_MAX_BYTES,
  VARIA_FORMAT_CONFIG_MAX_JSON_DEPTH,
  VARIA_FORMAT_CONFIG_MAX_JSON_KEYS,
  VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS,
  variaFormatConfigFileSchema,
  type FolderFormatResolution
} from '../shared/formatting/folder-config'
import { readRegularFile, type RegularFileOptions } from './json-file'
import { profilePathsRefused } from './sandbox-guard'
import {
  nativeRealpath,
  normalizeCanonicalComparison,
  trimTrailingSeparator,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath
} from './ssis-workspace-registry'
import {
  isUnsafeTempOrStickyDirectory,
  resolveUnsafeTempRoots,
  type SqlFormatPathGuardDeps,
  type SqlFormatTrustStore
} from './sql-format-trust'

export interface VariaFormatConfigDeps extends SqlFormatPathGuardDeps {
  readonly lstatBigInt?: (path: string) => Promise<Pick<BigIntStats, 'dev' | 'ino' | 'mtimeNs' | 'size' | 'isSymbolicLink' | 'isFile' | 'isDirectory'>>
  readonly readRegularFile?: (path: string, limit: number, options?: RegularFileOptions) => Promise<Buffer | undefined>
  readonly homedir?: () => string
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
  readonly bypassCache?: boolean
}

export type TrustStoreLookup = Pick<SqlFormatTrustStore, 'isTrusted'> & { readonly generation?: number }

interface CachedDirStamp {
  readonly dir: string
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: bigint
  readonly mtimeNs: bigint
}

interface CachedConfigStamp {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly mtimeNs: bigint
  readonly size: bigint
}

interface CachedFolderConfigEntry {
  readonly trustGeneration: number
  readonly resolution: FolderFormatResolution
  readonly dirStamps: readonly CachedDirStamp[]
  readonly configStamp: CachedConfigStamp | null
}

const MAX_FOLDER_CONFIG_CACHE_ENTRIES = 256
const folderConfigCacheByTrustStore = new WeakMap<object, Map<string, CachedFolderConfigEntry>>()

function canUseFolderCache(deps: VariaFormatConfigDeps): boolean {
  if (deps.bypassCache) return false
  return !deps.lstat && !deps.lstatBigInt && !deps.realpath && !deps.readlink && !deps.stat && !deps.statMode && !deps.readRegularFile
}

function getCacheForStore(trustStore: object): Map<string, CachedFolderConfigEntry> {
  let map = folderConfigCacheByTrustStore.get(trustStore)
  if (!map) {
    map = new Map()
    folderConfigCacheByTrustStore.set(trustStore, map)
  }
  return map
}

async function isCacheEntryFresh(
  entry: CachedFolderConfigEntry,
  trustGeneration: number,
  pathOps: typeof posix | typeof win32
): Promise<boolean> {
  if (entry.trustGeneration !== trustGeneration) return false
  try {
    const checks: Promise<boolean>[] = entry.dirStamps.map(async stamp => {
      const st = await lstat(stamp.dir, { bigint: true })
      return st.isDirectory()
        && !st.isSymbolicLink()
        && st.dev === stamp.dev
        && st.ino === stamp.ino
        && st.mode === stamp.mode
        && st.mtimeNs === stamp.mtimeNs
    })
    // Verify no closer `.varia-format.json` appeared in any walked directory below `configDir` (or any walked dir on miss).
    const absentDirs = entry.configStamp ? entry.dirStamps.slice(0, -1) : entry.dirStamps
    for (const stamp of absentDirs) {
      checks.push((async () => {
        try {
          await lstat(pathOps.join(stamp.dir, VARIA_FORMAT_CONFIG_FILENAME))
          return false
        } catch (error) {
          return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
        }
      })())
    }
    if (entry.configStamp) {
      const cfg = entry.configStamp
      checks.push((async () => {
        const st = await lstat(cfg.path, { bigint: true })
        return st.isFile() && !st.isSymbolicLink()
          && st.dev === cfg.dev
          && st.ino === cfg.ino
          && st.mtimeNs === cfg.mtimeNs
          && st.size === cfg.size
      })())
    }
    const results = await Promise.all(checks)
    return results.every(Boolean)
  } catch {
    return false
  }
}

/** Formats the synthetic folder profile name, truncating cleanly to `formatProfileLimits.maxProfileNameLength` (64 chars). */
export function formatFolderProfileName(folderName: string): string {
  const prefix = 'Folder ('
  const suffix = ')'
  const maxInner = formatProfileLimits.maxProfileNameLength - prefix.length - suffix.length
  if (folderName.length <= maxInner) return `${prefix}${folderName}${suffix}`
  let head = folderName.slice(0, Math.max(1, maxInner - 1))
  // Guard against splitting a UTF-16 surrogate pair at the truncation boundary.
  if (head.length > 0 && (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800) {
    head = head.slice(0, -1)
  }
  return `${prefix}${head}…${suffix}`
}

export interface SessionFileResolver {
  sessionFile(fileId: string): { path: string; fileSha256?: string } | undefined
}

/** Checks JSON nesting depth and total key/element count to bound untrusted config parsing. */
export function checkJsonComplexity(
  value: unknown,
  maxDepth = VARIA_FORMAT_CONFIG_MAX_JSON_DEPTH,
  maxKeys = VARIA_FORMAT_CONFIG_MAX_JSON_KEYS
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let keys = 0
  const walk = (node: unknown, depth: number): string | null => {
    if (depth > maxDepth) return `JSON nesting exceeds maximum depth of ${maxDepth}.`
    if (node === null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      if (node.length > maxKeys) return `JSON exceeds maximum key/element limit of ${maxKeys}.`
      for (const item of node) {
        if (++keys > maxKeys) return `JSON exceeds maximum key/element limit of ${maxKeys}.`
        const err = walk(item, depth + 1)
        if (err) return err
      }
      return null
    }
    const entries = Object.keys(node as Record<string, unknown>)
    for (const key of entries) {
      if (++keys > maxKeys) return `JSON exceeds maximum key/element limit of ${maxKeys}.`
      const err = walk((node as Record<string, unknown>)[key], depth + 1)
      if (err) return err
    }
    return null
  }
  const error = walk(value, 0)
  return error ? { ok: false, reason: error } : { ok: true }
}

async function hasGitMarker(dir: string, pathOps: typeof posix | typeof win32, ls: (p: string) => Promise<unknown>): Promise<boolean> {
  try {
    await ls(pathOps.join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * Discovers and validates a `.varia-format.json` for a saved SQL script path.
 * - Never traverses UNC shares, NT/Win32 device paths, ADS, unsafe symlinks/junctions, or `/tmp`/`os.tmpdir()`.
 * - Runs `verifyNoUnsafeSymlinksBeforeRealpath` BEFORE `nativeRealpath`.
 * - Caps upward walk at 16 levels, stopping at `.git`, home directory, or filesystem root.
 * - Rejects symlinked `.varia-format.json` and reads via `readRegularFile(..., 65_536, { followLinks: false, expect })`.
 * - Forbids ALL `[B]` Engine Behavior keys and URL/path `extends`.
 * - Untrusted folders report `{ found: true, trusted: false, ignoredReason: 'untrusted' }` and NEVER apply overrides
 *   (and never affect or block Rewrite rules on the user's own profiles!).
 */
export async function loadVariaFormatConfigForScriptPath(
  scriptPath: string,
  trustStore: TrustStoreLookup,
  deps: VariaFormatConfigDeps = {}
): Promise<FolderFormatResolution> {
  const refused = deps.pathsRefused ?? profilePathsRefused(deps.smokeProfile ?? null)
  if (refused) {
    return { found: false, trusted: false, ignoredReason: 'smokeRefused' }
  }

  const platform = deps.platform ?? process.platform
  const pathOps = platform === 'win32' ? win32 : posix
  const useCache = canUseFolderCache(deps) && typeof trustStore.generation === 'number'
  const trustGen = trustStore.generation ?? -1

  const rp = deps.realpath ?? nativeRealpath
  const ls = deps.lstat ?? (p => lstat(p))
  const lsBig = deps.lstatBigInt ?? (p => lstat(p, { bigint: true }))
  const rl = deps.readlink ?? (p => readlink(p))
  const readReg = deps.readRegularFile ?? readRegularFile
  const getHome = deps.homedir ?? homedir
  const guardDeps: SqlFormatPathGuardDeps = {
    platform,
    realpath: rp,
    lstat: ls,
    stat: deps.stat ?? (p => stat(p)),
    statMode: deps.statMode ?? (p => stat(p)),
    readlink: rl,
    tmpdir: deps.tmpdir ?? tmpdir,
    includeDefaultPosixTempRoots: deps.includeDefaultPosixTempRoots
  }

  // 1. Validate raw script path syntax and walk symlinks BEFORE calling nativeRealpath (never bypassed by cache).
  try {
    validateRawPathSyntax(scriptPath, true, platform)
    await verifyNoUnsafeSymlinksBeforeRealpath(scriptPath, guardDeps)
  } catch (error) {
    return {
      found: false,
      trusted: false,
      ignoredReason: 'unsafePath',
      error: error instanceof Error ? error.message : 'Script path is unsafe for .varia-format.json lookup.'
    }
  }

  const rawDir = pathOps.dirname(scriptPath)
  let currentDir: string
  try {
    validateRawPathSyntax(rawDir, true, platform)
    currentDir = trimTrailingSeparator(await rp(rawDir), platform)
    validateRawPathSyntax(currentDir, true, platform)
  } catch (error) {
    return {
      found: false,
      trusted: false,
      ignoredReason: 'unsafePath',
      error: error instanceof Error ? error.message : 'Script directory could not be safely canonicalized.'
    }
  }

  // Compute canonical home boundary (if resolvable).
  let homeKey: string | null = null
  const rawHome = getHome()
  if (rawHome) {
    try {
      const realHome = await rp(rawHome)
      homeKey = normalizeCanonicalComparison(realHome, platform)
    } catch {
      homeKey = normalizeCanonicalComparison(rawHome, platform)
    }
  }

  // Cache lookup runs strictly AFTER symlink verification + realpath, keyed on canonical `currentDir`.
  const cacheKey = useCache
    ? `${currentDir}\0${platform}\0${(deps.tmpdir ?? tmpdir)()}\0${homeKey ?? ''}\0${deps.includeDefaultPosixTempRoots !== false ? '1' : '0'}`
    : ''
  if (useCache) {
    const storeCache = getCacheForStore(trustStore)
    const cached = storeCache.get(cacheKey)
    if (cached && await isCacheEntryFresh(cached, trustGen, pathOps)) {
      return structuredClone(cached.resolution)
    }
    if (cached) storeCache.delete(cacheKey)
  }

  let cacheable = useCache
  const storeCacheResult = (
    resolution: FolderFormatResolution,
    dirStamps: readonly CachedDirStamp[],
    configStamp: CachedConfigStamp | null
  ): FolderFormatResolution => {
    if (
      cacheable
      && dirStamps.length > 0
      && (!resolution.found || configStamp !== null)
      && resolution.ignoredReason !== 'unsafePath'
      && resolution.ignoredReason !== 'smokeRefused'
    ) {
      const storeCache = getCacheForStore(trustStore)
      if (storeCache.size >= MAX_FOLDER_CONFIG_CACHE_ENTRIES) {
        const oldestKey = storeCache.keys().next().value
        if (oldestKey !== undefined) storeCache.delete(oldestKey)
      }
      storeCache.set(cacheKey, {
        trustGeneration: trustGen,
        resolution: structuredClone(resolution),
        dirStamps,
        configStamp
      })
    }
    return resolution
  }

  // Hoist tmpdir realpath resolution ONCE before the upward directory walk.
  const unsafeTempRoots = await resolveUnsafeTempRoots(guardDeps)
  const walkedDirStamps: CachedDirStamp[] = []

  // 2. Bounded upward walk (max 16 levels, stopping at `.git`, home, or filesystem root).
  for (let level = 0; level < VARIA_FORMAT_CONFIG_MAX_WALK_LEVELS; level++) {
    // Never load configs from /tmp, world-writable sticky dirs, or os.tmpdir().
    if (await isUnsafeTempOrStickyDirectory(currentDir, guardDeps, unsafeTempRoots)) {
      return { found: false, trusted: false, ignoredReason: 'unsafePath' }
    }
    if (cacheable) {
      try {
        const dirSt = await lstat(currentDir, { bigint: true })
        walkedDirStamps.push({ dir: currentDir, dev: dirSt.dev, ino: dirSt.ino, mode: dirSt.mode, mtimeNs: dirSt.mtimeNs })
      } catch {
        cacheable = false
      }
    }

    const candidate = pathOps.join(currentDir, VARIA_FORMAT_CONFIG_FILENAME)
    let entryStat: Pick<BigIntStats, 'dev' | 'ino' | 'mtimeNs' | 'size' | 'isSymbolicLink' | 'isFile' | 'isDirectory'> | undefined
    try {
      entryStat = await lsBig(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { found: false, trusted: false, ignoredReason: 'unsafePath', error: 'Unable to inspect .varia-format.json.' }
      }
    }

    if (entryStat) {
      const folderName = pathOps.basename(currentDir) || currentDir
      const ancestorField = level > 0 ? { isAncestorDir: true as const } : {}
      // Reject symlinks and non-regular files at `.varia-format.json`.
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
        return {
          found: true,
          trusted: false,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'unsafePath',
          error: '.varia-format.json must be a regular file (symbolic links and special files are rejected).'
        }
      }

      const configStamp: CachedConfigStamp | null = typeof entryStat.mtimeNs === 'bigint' && typeof entryStat.size === 'bigint'
        ? { path: candidate, dev: entryStat.dev, ino: entryStat.ino, mtimeNs: entryStat.mtimeNs, size: entryStat.size }
        : null

      // Check folder trust BEFORE parsing/applying any untrusted config rules.
      const trusted = await trustStore.isTrusted(currentDir)
      if (!trusted) {
        return storeCacheResult({
          found: true,
          trusted: false,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'untrusted'
        }, walkedDirStamps, configStamp)
      }

      // TOCTOU-safe bounded regular-file read pinned to lstat's (dev, ino).
      let bytes: Buffer | undefined
      try {
        bytes = await readReg(candidate, VARIA_FORMAT_CONFIG_MAX_BYTES, {
          followLinks: false,
          expect: { dev: entryStat.dev, ino: entryStat.ino }
        })
      } catch {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'unsafePath',
          error: 'Could not safely read .varia-format.json.'
        }
      }

      if (!bytes) {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'unsafePath',
          error: '.varia-format.json changed or was replaced during read (TOCTOU guard).'
        }
      }

      if (bytes.length > VARIA_FORMAT_CONFIG_MAX_BYTES) {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'tooLarge',
          error: `.varia-format.json exceeds the ${VARIA_FORMAT_CONFIG_MAX_BYTES} byte limit.`
        }
      }

      let rawText: string
      try {
        rawText = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'invalid',
          error: '.varia-format.json must be valid UTF-8.'
        }
      }

      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawText)
      } catch {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'invalid',
          error: '.varia-format.json contains invalid JSON.'
        }
      }

      const complexity = checkJsonComplexity(parsedJson)
      if (!complexity.ok) {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'invalid',
          error: complexity.reason
        }
      }

      const forbiddenBehavior = findForbiddenBehaviorKey(parsedJson)
      if (forbiddenBehavior) {
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'invalid',
          error: `Engine behavior setting '${forbiddenBehavior}' is forbidden in .varia-format.json.`
        }
      }

      const validated = variaFormatConfigFileSchema.safeParse(parsedJson)
      if (!validated.success) {
        const firstIssue = validated.error.issues[0]
        return {
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          ignoredReason: 'invalid',
          error: firstIssue ? firstIssue.message : '.varia-format.json failed schema validation.'
        }
      }

      const config = validated.data
      const namedProfile = config.defaultProfile ?? config.profile
      const hasInlineOverrides = (config.overrides && Object.keys(config.overrides).length > 0)
        || (config.enabledClasses && Object.keys(config.enabledClasses).length > 0)

      if (hasInlineOverrides) {
        return storeCacheResult({
          found: true,
          trusted: true,
          configDir: currentDir,
          configPath: candidate,
          folderName,
          ...ancestorField,
          inlineConfig: {
            name: config.name ?? formatFolderProfileName(folderName),
            ...config.description ? { description: config.description } : {},
            extends: config.extends ?? namedProfile ?? 'varia-calm',
            baseVersion: config.baseVersion ?? CURRENT_FORMAT_SCHEMA_VERSION,
            ...config.enabledClasses ? { enabledClasses: config.enabledClasses } : {},
            overrides: config.overrides ?? {}
          }
        }, walkedDirStamps, configStamp)
      }

      return storeCacheResult({
        found: true,
        trusted: true,
        configDir: currentDir,
        configPath: candidate,
        folderName,
        ...ancestorField,
        profileId: namedProfile ?? config.extends ?? 'varia-calm'
      }, walkedDirStamps, configStamp)
    }

    // Stop boundary checks AFTER inspecting `currentDir`.
    if (await hasGitMarker(currentDir, pathOps, ls)) break
    if (homeKey && normalizeCanonicalComparison(currentDir, platform) === homeKey) break

    const parent = trimTrailingSeparator(pathOps.dirname(currentDir), platform)
    if (normalizeCanonicalComparison(parent, platform) === normalizeCanonicalComparison(currentDir, platform)) break
    currentDir = parent
  }

  return storeCacheResult({ found: false, trusted: false }, walkedDirStamps, null)
}

/**
 * Main-process entry point: resolves the script's directory strictly via `SqlFileStore.sessionFile(fileId)?.path`.
 * Never accepts raw path strings from renderer and returns `null` cleanly on unsaved/unregistered tabs.
 */
export async function resolveFolderFormatConfigForFileId(
  fileId: string | undefined,
  files: SessionFileResolver,
  trustStore: TrustStoreLookup,
  deps: VariaFormatConfigDeps = {}
): Promise<FolderFormatResolution | null> {
  if (!fileId) return null
  const session = files.sessionFile(fileId)
  if (!session?.path) return null
  return loadVariaFormatConfigForScriptPath(session.path, trustStore, deps)
}

/**
 * Main-process trust grant strictly by registered `fileId` + displayed `expectedConfigDir`:
 * freshly re-discovers the script's `.varia-format.json` directory in main (bypassing cache),
 * refuses if `configDir` changed or `ignoredReason !== 'untrusted'`, trusts that exact canonical directory,
 * and returns the freshly re-resolved config.
 */
export async function trustFolderFormatConfigForFileId(
  fileId: string,
  expectedConfigDir: string,
  files: SessionFileResolver,
  trustStore: TrustStoreLookup & Pick<SqlFormatTrustStore, 'trust'>,
  deps: VariaFormatConfigDeps = {}
): Promise<FolderFormatResolution | null> {
  const platform = deps.platform ?? process.platform
  const initial = await resolveFolderFormatConfigForFileId(fileId, files, trustStore, { ...deps, bypassCache: true })
  if (!initial) return null
  if (!initial.found || !initial.configDir) {
    return {
      ...initial,
      trusted: false,
      error: initial.error ?? 'No .varia-format.json configuration was found for this script.'
    }
  }
  const actualKey = normalizeCanonicalComparison(trimTrailingSeparator(initial.configDir, platform), platform)
  const expectedKey = normalizeCanonicalComparison(trimTrailingSeparator(expectedConfigDir, platform), platform)
  if (actualKey !== expectedKey) {
    return {
      ...initial,
      trusted: false,
      error: `Refused to trust folder: discovered .varia-format.json directory "${initial.configDir}" does not match expected "${expectedConfigDir}".`
    }
  }
  if (initial.trusted && !initial.ignoredReason) {
    return initial
  }
  if (initial.ignoredReason !== 'untrusted') {
    return {
      ...initial,
      trusted: false,
      error: initial.error ?? 'Only an untrusted folder with a regular .varia-format.json file can be trusted.'
    }
  }
  await trustStore.trust(initial.configDir)
  return resolveFolderFormatConfigForFileId(fileId, files, trustStore, { ...deps, bypassCache: true })
}

// Re-export helpers used in tests for convenience
export { dirname as nodeDirname, basename as nodeBasename, join as nodeJoin }
