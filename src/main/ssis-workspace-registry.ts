import { createHash, randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { lstat, readlink, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, parse, posix, resolve, sep, win32 } from 'node:path'
import { ssisStudioLimits } from '../shared/ssis-studio/contracts.ts'
import { mapBounded } from './async-pool'
import { profilePathsRefused } from './sandbox-guard'

/** Native OS canonicalization (expands Windows 8.3 short names like `RUNNER~1` and resolves symlinks). */
export function nativeRealpath(path: string): Promise<string> {
  return new Promise<string>((resolvePath, rejectPath) => {
    fsRealpath.native(path, (error, resolved) => (error ? rejectPath(error) : resolvePath(resolved)))
  })
}

const maxSymlinkHops = 32
const windowsReservedNames = new Set([
  'con', 'prn', 'aux', 'nul',
  'com0', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'com\u00b9', 'com\u00b2', 'com\u00b3',
  'lpt0', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  'lpt\u00b9', 'lpt\u00b2', 'lpt\u00b3'
])

export class SsisPathViolationError extends Error {
  readonly code = 'SSIS_PATH_VIOLATION' as const
  readonly fsCode?: string
  constructor(message: string, fsCode?: string) {
    super(message)
    this.name = 'SsisPathViolationError'
    if (fsCode) this.fsCode = fsCode
  }
}

export interface SsisPathGuardDeps {
  readonly platform?: NodeJS.Platform
  readonly realpath?: (path: string) => Promise<string>
  readonly lstat?: (path: string) => Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>
  readonly stat?: (path: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }>
  readonly readlink?: (path: string) => Promise<string>
}

export interface ExternalProjectAuthorizationRequest {
  readonly projectName: string
  readonly relativePath: string
  readonly canonicalPath: string
  readonly canonicalRoot: string
}

export type SsisHandleKind = 'solution' | 'project' | 'standalone' | 'file' | 'folder'

export interface RegisteredSsisHandle {
  readonly id: string
  readonly kind: SsisHandleKind
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly projectKey?: string
  readonly isExternal: boolean
  readonly parentSolutionId?: string
}

export interface SsisWorkspaceRegistryOptions extends SsisPathGuardDeps {
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
}

function isCaseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function normalizeCanonicalComparison(path: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = trimTrailingSeparator(path, platform)
  const unified = platform === 'win32' ? trimmed.replace(/\//g, '\\') : trimmed
  return isCaseInsensitive(platform) ? unified.toLowerCase() : unified
}

export function canonicalPathHash(canonicalPath: string, platform: NodeJS.Platform = process.platform): string {
  return createHash('sha256').update(normalizeCanonicalComparison(canonicalPath, platform)).digest('hex')
}

export function trimTrailingSeparator(path: string, platform: NodeJS.Platform = process.platform): string {
  const root = platform === 'win32' ? winRootPrefix(path) : (path.startsWith('/') ? '/' : '')
  if (root && normalizeSlash(path, platform) === normalizeSlash(root, platform)) return path
  return path.replace(/[\\/]+$/, '') || path
}

function normalizeSlash(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.replace(/\//g, '\\').toLowerCase() : value
}

function winRootPrefix(path: string): string {
  if (path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path)) return path.slice(0, 3)
  if (path.startsWith('/') || path.startsWith('\\')) return path[0]
  return ''
}

export function isRootedSyntax(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!path) return false
  if (platform === 'win32') {
    if (path[0] === '/' || path[0] === '\\') return true
    return path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path)
  }
  return path[0] === '/'
}

function rootPrefixLength(path: string, platform: NodeJS.Platform = process.platform): number {
  if (platform === 'win32') {
    if (path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path)) return 3
    if (path.length >= 1 && (path[0] === '/' || path[0] === '\\')) return 1
    return 0
  }
  return path.length >= 1 && path[0] === '/' ? 1 : 0
}

export function validateRawPathSyntax(path: string, isRoot: boolean, platform: NodeJS.Platform = process.platform): void {
  if (!path || !path.trim()) throw new SsisPathViolationError('Path must not be empty.')
  if (path.length > ssisStudioLimits.maxPathChars) {
    throw new SsisPathViolationError(`Path exceeds maximum length of ${ssisStudioLimits.maxPathChars} characters.`)
  }
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new SsisPathViolationError('Path contains forbidden control characters.')
    }
  }
  // Refuse UNC shares and Win32/NT device prefixes on ALL platforms before any OS call.
  if (
    path.startsWith('\\\\')
    || path.startsWith('//')
    || path.startsWith('\\??\\')
    || path.startsWith('/??/')
    || path.startsWith('\\/')
    || path.startsWith('/\\')
  ) {
    throw new SsisPathViolationError('UNC shares and NT/Win32 device paths are prohibited.')
  }
  // Refuse drive-relative paths like "C:foo.dtsx".
  if (path.length >= 2 && /^[A-Za-z]:/.test(path)) {
    if (path.length === 2 || (path[2] !== '\\' && path[2] !== '/')) {
      throw new SsisPathViolationError('Drive-relative paths are prohibited.')
    }
    if (!isRoot && platform !== 'win32') {
      throw new SsisPathViolationError('Windows drive-qualified paths are prohibited on this platform.')
    }
  }
  // Refuse NTFS Alternate Data Streams (any colon past optional drive prefix).
  const colonStart = path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path) ? 3 : 0
  if (path.indexOf(':', colonStart) >= 0) {
    throw new SsisPathViolationError('Colons and NTFS Alternate Data Streams are prohibited.')
  }
  // Refuse parent traversal on workspace roots; segment-level checks (.git, Windows reserved names,
  // wildcards, trailing dots/spaces) are applied strictly to segments INSIDE `canonicalRoot`
  // (matching `SsisPathGuard.cs`) so benign ancestors above the root are never rejected.
  if (isRoot) {
    const body = path.slice(colonStart)
    for (const rawSeg of body.split(/[\\/]+/)) {
      if (rawSeg === '..') {
        throw new SsisPathViolationError("Parent directory traversal ('..') is prohibited.")
      }
    }
  }
}

export function validatePathSegment(segment: string): void {
  if (!segment) throw new SsisPathViolationError('Path contains an empty segment.')
  if (segment === '..') throw new SsisPathViolationError("Parent directory traversal ('..') is prohibited.")
  if (segment.includes(':')) throw new SsisPathViolationError('Colons and NTFS Alternate Data Streams are prohibited.')
  if (/[*?"<>|]/.test(segment)) throw new SsisPathViolationError('Path contains forbidden wildcard or shell characters.')
  if (segment.endsWith('.') || segment.endsWith(' ')) {
    throw new SsisPathViolationError('Path segments ending with a dot or space are prohibited.')
  }
  if (segment.toLowerCase() === '.git') {
    throw new SsisPathViolationError("Access to '.git' directories is prohibited.")
  }
  const dot = segment.indexOf('.')
  const stem = (dot >= 0 ? segment.slice(0, dot) : segment).replace(/[. ]+$/, '').toLowerCase()
  if (windowsReservedNames.has(stem)) {
    throw new SsisPathViolationError(`Windows reserved device name '${stem}' is prohibited.`)
  }
}

export function isUnsafeLinkTarget(target: string, platform: NodeJS.Platform): boolean {
  if (!target || !target.trim() || /[\x00-\x1f\x7f]/.test(target)) return true
  if (
    target.startsWith('\\\\')
    || target.startsWith('//')
    || target.startsWith('\\??\\')
    || target.startsWith('/??/')
    || target.startsWith('\\/')
    || target.startsWith('/\\')
  ) return true
  if (target.length >= 2 && /^[A-Za-z]:/.test(target) && (target.length === 2 || (target[2] !== '\\' && target[2] !== '/'))) {
    return true
  }
  const colonStart = target.length >= 3 && /^[A-Za-z]:[\\/]/.test(target) ? 3 : 0
  if (target.indexOf(':', colonStart) >= 0) return true
  if (platform === 'win32' && !isRootedSyntax(target, platform)) {
    const first = target.split(/[\\/]/, 2)[0].toLowerCase()
    if (first === 'globalroot' || first === 'global' || first === 'unc' || first.startsWith('volume{') || first === '?' || first === '??' || first.includes(':')) {
      return true
    }
  }
  return false
}

export function isPathContained(
  canonicalRoot: string,
  candidate: string,
  allowRoot = false,
  platform: NodeJS.Platform = process.platform
): boolean {
  const rootCmp = normalizeCanonicalComparison(canonicalRoot, platform)
  const candCmp = normalizeCanonicalComparison(candidate, platform)
  if (candCmp === rootCmp) return allowRoot
  const separator = platform === 'win32' ? '\\' : '/'
  const prefix = rootCmp.endsWith(separator) || rootCmp.endsWith('/') ? rootCmp : rootCmp + separator
  return candCmp.startsWith(prefix)
}

function splitRelativeSegments(relative: string): string[] {
  const parts = relative.split(/[\\/]+/).filter(Boolean)
  const out: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    validatePathSegment(part)
    out.push(part)
  }
  return out
}

/**
 * Iteratively walks every existing prefix and multi-hop symlink target of an absolute path via
 * `lstat`/`readlink` BEFORE calling `realpath`, failing closed on any `readlink` error, hop-limit
 * overflow, or symlink targeting a UNC share, NT/Win32 device path, ADS, or unsafe target.
 * Prevents outbound SMB/NTLM resolution on Windows when canonicalizing any path.
 */
export async function verifyNoUnsafeSymlinksBeforeRealpath(
  absolutePath: string,
  deps: SsisPathGuardDeps = {}
): Promise<void> {
  const platform = deps.platform ?? process.platform
  const opsFor = (p: string) => (platform === 'win32' && (!p.startsWith('/') || p.includes('\\')) ? win32 : posix)
  const ls = deps.lstat ?? (p => lstat(p))
  const rl = deps.readlink ?? (p => readlink(p))
  if (isUnsafeLinkTarget(absolutePath, platform)) {
    throw new SsisPathViolationError('Path points to a prohibited UNC, device, or ADS target.')
  }
  const prefixLen = rootPrefixLength(absolutePath, platform)
  if (prefixLen === 0) {
    throw new SsisPathViolationError('Path must be fully qualified before canonicalization.')
  }

  let current = absolutePath.slice(0, prefixLen)
  const queue: Array<{ readonly segment: string; readonly fromLink: boolean }> = absolutePath
    .slice(prefixLen)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(segment => ({ segment, fromLink: false }))
  let hops = 0

  while (queue.length > 0) {
    const item = queue.shift()!
    const part = item.segment
    if (part === '.') continue
    const pathOps = opsFor(current)
    if (part === '..') {
      if (!item.fromLink) {
        throw new SsisPathViolationError("Parent directory traversal ('..') is prohibited.")
      }
      const parent = pathOps.dirname(current)
      current = parent && parent.length >= rootPrefixLength(current, platform) ? parent : current
      continue
    }

    const next = pathOps.join(current, part)
    let entry: { isSymbolicLink(): boolean } | undefined
    try {
      entry = await ls(next)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      throw new SsisPathViolationError('Path could not be inspected safely before canonicalization.')
    }

    if (entry.isSymbolicLink()) {
      hops++
      if (hops > maxSymlinkHops) {
        throw new SsisPathViolationError('Too many symbolic link hops while inspecting path.')
      }
      let target: string
      try {
        target = await rl(next)
      } catch {
        throw new SsisPathViolationError('Symbolic link target could not be read.')
      }
      if (isUnsafeLinkTarget(target, platform)) {
        throw new SsisPathViolationError('Symbolic link points to a prohibited UNC, device, or ADS target.')
      }

      const targetPrefixLen = rootPrefixLength(target, platform)
      const targetParts = (targetPrefixLen > 0 ? target.slice(targetPrefixLen) : target)
        .split(/[\\/]+/)
        .filter(Boolean)
        .map(segment => ({ segment, fromLink: true }))

      if (targetPrefixLen > 0) {
        if (platform === 'win32' && targetPrefixLen === 1) {
          // Preserve current drive prefix (e.g. `D:\`) for Windows root-relative link targets (`\foo\bar`).
          const curPrefixLen = rootPrefixLength(current, platform)
          if (curPrefixLen !== 3) {
            throw new SsisPathViolationError('Drive-relative symbolic link target without a drive root is prohibited.')
          }
          current = current.slice(0, 3)
        } else {
          current = target.slice(0, targetPrefixLen)
        }
      }
      // Prepend resolved symlink segments ahead of remaining path segments so every hop is inspected iteratively.
      queue.unshift(...targetParts)
    } else {
      current = next
    }
  }
}

/** Validates and canonicalizes an existing local directory as a workspace root. */
export async function canonicalizeWorkspaceRoot(rootPath: string, deps: SsisPathGuardDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform
  const rp = deps.realpath ?? nativeRealpath
  const st = deps.stat ?? (p => stat(p))

  validateRawPathSyntax(rootPath, true, platform)
  if (!isRootedSyntax(rootPath, platform) && !isAbsolute(rootPath)) {
    throw new SsisPathViolationError('Workspace root path must be fully qualified.')
  }
  const prefixLen = rootPrefixLength(rootPath, platform)
  const tailParts = rootPath.slice(prefixLen).split(/[\\/]+/).filter(Boolean)
  if (tailParts.includes('..')) {
    throw new SsisPathViolationError("Workspace root path must not contain parent directory traversal ('..').")
  }

  await verifyNoUnsafeSymlinksBeforeRealpath(rootPath, deps)

  let canonical: string
  try {
    canonical = await rp(rootPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    throw new SsisPathViolationError('Workspace root directory does not exist or could not be canonicalized.', code === 'ENOENT' || code === 'ENOTDIR' ? code : undefined)
  }

  validateRawPathSyntax(canonical, true, platform)
  let info
  try {
    info = await st(canonical)
  } catch {
    throw new SsisPathViolationError('Workspace root directory could not be inspected.')
  }
  if (!info.isDirectory()) {
    throw new SsisPathViolationError('Workspace root must be a directory.')
  }
  return trimTrailingSeparator(canonical, platform)
}

export interface ContainedChildResult {
  readonly canonicalPath: string
  readonly isDirectory: boolean
  readonly isFile: boolean
  readonly isSymbolicLink: boolean
  readonly size: number
}

/**
 * Fast-path containment check for directory walkers whose `canonicalParentDir` has ALREADY been
 * canonicalized and verified to reside inside `canonicalRoot`.
 * - Non-symlink direct children pay a single `lstat` syscall instead of repeating `O(depth)` ancestor
 *   `canonicalizeWorkspaceRoot` + `lstat` + `realpath` calls per file.
 * - Symlinks still undergo full iterative hop-by-hop pre-`realpath` validation and containment checks
 *   (or fail closed immediately when `rejectSymlinks` is true).
 */
export async function resolveContainedChild(
  canonicalRoot: string,
  canonicalParentDir: string,
  childName: string,
  deps: SsisPathGuardDeps = {},
  options: { readonly rejectSymlinks?: boolean } = {}
): Promise<ContainedChildResult> {
  const platform = deps.platform ?? process.platform
  const pathOps = platform === 'win32' ? win32 : posix
  if (!childName || childName === '.' || childName.includes('/') || childName.includes('\\')) {
    throw new SsisPathViolationError('Child entry name must be a single path segment.')
  }
  validatePathSegment(childName)

  const trimmedRoot = trimTrailingSeparator(canonicalRoot, platform)
  const childPath = pathOps.join(canonicalParentDir, childName)
  const entry = deps.lstat ? await deps.lstat(childPath) : await lstat(childPath)
  const size = 'size' in entry && typeof (entry as { size?: unknown }).size === 'number'
    ? (entry as { size: number }).size
    : 0

  if (!entry.isSymbolicLink()) {
    if (!isPathContained(trimmedRoot, childPath, false, platform)) {
      throw new SsisPathViolationError('Child path escapes the workspace root.')
    }
    const isFile = 'isFile' in entry && typeof (entry as { isFile?: unknown }).isFile === 'function'
      ? (entry as { isFile(): boolean }).isFile()
      : !entry.isDirectory()
    return {
      canonicalPath: childPath,
      isDirectory: entry.isDirectory(),
      isFile,
      isSymbolicLink: false,
      size
    }
  }

  if (options.rejectSymlinks) {
    throw new SsisPathViolationError(`Refusing to follow symbolic link '${childName}' inside workspace.`)
  }

  await verifyNoUnsafeSymlinksBeforeRealpath(childPath, deps)
  const rp = deps.realpath ?? nativeRealpath
  let target: string
  try {
    target = trimTrailingSeparator(await rp(childPath), platform)
  } catch {
    throw new SsisPathViolationError('Dangling or unreadable symbolic link is prohibited.')
  }
  validateRawPathSyntax(target, false, platform)
  if (!isPathContained(trimmedRoot, target, false, platform)) {
    throw new SsisPathViolationError('Symbolic link or reparse point escapes the workspace root.')
  }
  const tail = target.slice(trimmedRoot.length).replace(/^[\\/]+/, '')
  if (tail) splitRelativeSegments(tail)
  const targetInfo = deps.stat ? await deps.stat(target) : await stat(target)
  const targetSize = 'size' in targetInfo && typeof (targetInfo as { size?: unknown }).size === 'number'
    ? (targetInfo as { size: number }).size
    : 0
  return {
    canonicalPath: target,
    isDirectory: targetInfo.isDirectory(),
    isFile: targetInfo.isFile(),
    isSymbolicLink: true,
    size: targetSize
  }
}

/** Resolves a candidate path and enforces strict containment within `canonicalRoot` after symlink/reparse resolution. */
export async function resolveContainedPath(
  rootPath: string,
  candidatePath: string,
  deps: SsisPathGuardDeps = {},
  options: { readonly allowRoot?: boolean } = {}
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const rp = deps.realpath ?? nativeRealpath
  const ls = deps.lstat ?? (p => lstat(p))
  const allowRoot = options.allowRoot ?? false

  const canonicalRoot = await canonicalizeWorkspaceRoot(rootPath, deps)
  validateRawPathSyntax(candidatePath, false, platform)

  let segments: string[]
  if (isRootedSyntax(candidatePath, platform)) {
    await verifyNoUnsafeSymlinksBeforeRealpath(candidatePath, deps)
    const prefixLen = rootPrefixLength(candidatePath, platform)
    const rawRoot = candidatePath.slice(0, prefixLen)
    const rawParts = candidatePath.slice(prefixLen).split(/[\\/]+/).filter(Boolean)
    const cleaned: string[] = []
    for (const part of rawParts) {
      if (part === '..') throw new SsisPathViolationError("Parent directory traversal ('..') is prohibited.")
      if (part === '.') continue
      cleaned.push(part)
    }

    const rootCmp = normalizeCanonicalComparison(canonicalRoot, platform)
    if (normalizeCanonicalComparison(rawRoot, platform) === rootCmp) {
      for (const seg of cleaned) validatePathSegment(seg)
      segments = cleaned
    } else {
      let matchedIndex = -1
      let prefix = rawRoot
      for (let i = 0; i < cleaned.length; i++) {
        prefix = join(prefix, cleaned[i])
        if (normalizeCanonicalComparison(prefix, platform) === rootCmp) {
          matchedIndex = i
          break
        }
        try {
          const resolvedPrefix = await rp(prefix)
          if (normalizeCanonicalComparison(resolvedPrefix, platform) === rootCmp) {
            matchedIndex = i
            break
          }
        } catch {
          // Ancestor prefix does not exist yet or cannot resolve; continue scanning.
        }
      }
      if (matchedIndex < 0) {
        throw new SsisPathViolationError('Candidate path is outside the workspace root.')
      }
      segments = cleaned.slice(matchedIndex + 1)
      for (const seg of segments) validatePathSegment(seg)
    }
  } else {
    segments = splitRelativeSegments(candidatePath)
  }

  if (segments.length === 0) {
    if (allowRoot) return canonicalRoot
    throw new SsisPathViolationError('Target path resolves to the workspace root directory itself.')
  }

  let current = canonicalRoot
  let hops = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    validatePathSegment(seg)
    const next = join(current, seg)
    let entry: { isSymbolicLink(): boolean; isDirectory(): boolean } | undefined
    try {
      entry = await ls(next)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // Non-existent target (e.g., file about to be created): validate all remaining segments lexically.
        current = next
        for (let j = i + 1; j < segments.length; j++) {
          validatePathSegment(segments[j])
          current = join(current, segments[j])
        }
        break
      }
      throw new SsisPathViolationError('Path could not be inspected safely.')
    }

    if (entry.isSymbolicLink()) {
      if (++hops > maxSymlinkHops) {
        throw new SsisPathViolationError('Path exceeds maximum symbolic link resolution depth.')
      }
      // Inspect the entire multi-hop symlink chain via lstat/readlink BEFORE calling nativeRealpath
      // and fail closed on any readlink error so multi-hop links cannot trigger outbound SMB/NTLM auth.
      await verifyNoUnsafeSymlinksBeforeRealpath(next, deps)
      let target: string
      try {
        target = await rp(next)
      } catch {
        throw new SsisPathViolationError('Dangling or unreadable symbolic link is prohibited.')
      }
      validateRawPathSyntax(target, false, platform)
      target = trimTrailingSeparator(target, platform)
      if (!isPathContained(canonicalRoot, target, true, platform)) {
        throw new SsisPathViolationError('Symbolic link or reparse point escapes the workspace root.')
      }
      if (normalizeCanonicalComparison(target, platform) !== normalizeCanonicalComparison(canonicalRoot, platform)) {
        const tail = target.slice(canonicalRoot.length).replace(/^[\\/]+/, '')
        splitRelativeSegments(tail)
      }
      current = target
    } else {
      let stepCanonical: string
      try {
        stepCanonical = trimTrailingSeparator(await rp(next), platform)
      } catch {
        throw new SsisPathViolationError('Path could not be canonicalized safely.')
      }
      validateRawPathSyntax(stepCanonical, false, platform)
      if (!isPathContained(canonicalRoot, stepCanonical, true, platform)) {
        throw new SsisPathViolationError('Path resolves outside the workspace root.')
      }
      current = stepCanonical
    }
  }

  if (!isPathContained(canonicalRoot, current, allowRoot, platform)) {
    throw new SsisPathViolationError('Resolved path escapes the workspace root.')
  }
  return current
}

/**
 * Resolves a relative candidate path against an ALREADY canonicalized workspace root/base directory.
 * Avoids repeating `canonicalizeWorkspaceRoot` (full ancestor walk + `realpath` + `stat`) and skips
 * redundant `realpath` calls on regular non-symlink, non-8.3 children while preserving identical
 * symlink/junction/UNC/ADS/traversal/`.git`/containment fail-closed invariants as `resolveContainedPath`.
 */
export async function resolveContainedPathFromCanonicalRoot(
  canonicalRoot: string,
  candidatePath: string,
  deps: SsisPathGuardDeps = {},
  options: { readonly allowRoot?: boolean } = {}
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const rp = deps.realpath ?? nativeRealpath
  const ls = deps.lstat ?? (p => lstat(p))
  const allowRoot = options.allowRoot ?? false

  validateRawPathSyntax(canonicalRoot, true, platform)
  if (!isRootedSyntax(canonicalRoot, platform)) {
    throw new SsisPathViolationError('Workspace root must be an absolute path.')
  }
  const trimmedRoot = trimTrailingSeparator(canonicalRoot, platform)

  validateRawPathSyntax(candidatePath, false, platform)
  if (isRootedSyntax(candidatePath, platform)) {
    return resolveContainedPath(trimmedRoot, candidatePath, deps, options)
  }

  const segments = splitRelativeSegments(candidatePath)
  if (segments.length === 0) {
    if (allowRoot) return trimmedRoot
    throw new SsisPathViolationError('Target path resolves to the workspace root directory itself.')
  }

  let current = trimmedRoot
  let hops = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    validatePathSegment(seg)
    const next = join(current, seg)
    let entry: { isSymbolicLink(): boolean; isDirectory(): boolean }
    try {
      entry = await ls(next)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        current = next
        for (let j = i + 1; j < segments.length; j++) {
          validatePathSegment(segments[j])
          current = join(current, segments[j])
        }
        break
      }
      throw new SsisPathViolationError('Path could not be inspected safely.')
    }

    if (entry.isSymbolicLink()) {
      if (++hops > maxSymlinkHops) {
        throw new SsisPathViolationError('Path exceeds maximum symbolic link resolution depth.')
      }
      await verifyNoUnsafeSymlinksBeforeRealpath(next, deps)
      let target: string
      try {
        target = await rp(next)
      } catch {
        throw new SsisPathViolationError('Dangling or unreadable symbolic link is prohibited.')
      }
      validateRawPathSyntax(target, false, platform)
      target = trimTrailingSeparator(target, platform)
      if (!isPathContained(trimmedRoot, target, true, platform)) {
        throw new SsisPathViolationError('Symbolic link or reparse point escapes the workspace root.')
      }
      if (normalizeCanonicalComparison(target, platform) !== normalizeCanonicalComparison(trimmedRoot, platform)) {
        const tail = target.slice(trimmedRoot.length).replace(/^[\\/]+/, '')
        splitRelativeSegments(tail)
      }
      current = target
    } else if (platform === 'win32' && seg.includes('~')) {
      let stepCanonical: string
      try {
        stepCanonical = trimTrailingSeparator(await rp(next), platform)
      } catch {
        throw new SsisPathViolationError('Path could not be canonicalized safely.')
      }
      validateRawPathSyntax(stepCanonical, false, platform)
      if (!isPathContained(trimmedRoot, stepCanonical, true, platform)) {
        throw new SsisPathViolationError('Path resolves outside the workspace root.')
      }
      current = stepCanonical
    } else {
      if (!isPathContained(trimmedRoot, next, true, platform)) {
        throw new SsisPathViolationError('Path resolves outside the workspace root.')
      }
      current = next
    }
  }

  if (!isPathContained(trimmedRoot, current, allowRoot, platform)) {
    throw new SsisPathViolationError('Resolved path escapes the workspace root.')
  }
  return current
}

/**
 * Main-process opaque handle registry for SSIS Studio.
 * Populated ONLY from OS file dialogs or validated `ssis-recent.json` entries (honoring `profilePathsRefused(smokeProfile)`).
 * Renderer callers pass only opaque UUIDs (`solutionId`, `projectId`, `fileId`, `locationId`) and never supply raw FS paths.
 */
export class SsisWorkspaceRegistry {
  private readonly handles = new Map<string, RegisteredSsisHandle>()
  private readonly folders = new Map<string, string>()
  private readonly refusedRecent: boolean
  private readonly deps: SsisPathGuardDeps

  constructor(options: SsisWorkspaceRegistryOptions = {}) {
    this.refusedRecent = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
    this.deps = {
      platform: options.platform,
      realpath: options.realpath,
      lstat: options.lstat,
      stat: options.stat,
      readlink: options.readlink
    }
  }

  get platform(): NodeJS.Platform { return this.deps.platform ?? process.platform }

  /** Registers a solution, project, or standalone package picked directly from an OS file dialog. */
  async registerFromDialog(kind: 'solution' | 'project' | 'standalone', selectedPath: string): Promise<RegisteredSsisHandle> {
    return this.registerEntry(kind, selectedPath)
  }

  /** Registers a recent entry from `ssis-recent.json`. Refused during packaged smoke runs (`profilePathsRefused`). */
  async registerFromRecent(kind: 'solution' | 'project' | 'standalone', recentPath: string): Promise<RegisteredSsisHandle> {
    if (this.refusedRecent) {
      throw new SsisPathViolationError('Opening recent profile paths is disabled in smoke profile mode.')
    }
    return this.registerEntry(kind, recentPath)
  }

  /** Registers an opaque destination folder token picked via an OS folder dialog (for New SSIS Project). */
  async registerFolderFromDialog(selectedDir: string): Promise<{ readonly locationId: string; readonly canonicalRoot: string }> {
    const canonicalRoot = await canonicalizeWorkspaceRoot(selectedDir, this.deps)
    const locationId = randomUUID()
    this.folders.set(locationId, canonicalRoot)
    return { locationId, canonicalRoot }
  }

  /** Resolves an opaque folder token returned by `registerFolderFromDialog`. */
  getPickedFolder(locationId: string): string | undefined {
    return this.folders.get(locationId)
  }

  /**
   * Registers a project referenced by an open `.sln`/`.slnx`.
   * If the project lies inside the solution's canonical root, it registers directly.
   * If it references an external sibling `.dtproj` outside the solution directory, main canonicalizes it (still
   * refusing UNC, device paths, ADS, `.git`, reserved names, and unsafe links) and invokes `authorizeExternal`
   * before granting it a separate canonical root handle (which starts Untrusted).
   */
  async registerSolutionProject(
    solutionId: string,
    projectName: string,
    relativePath: string,
    projectGuid: string,
    authorizeExternal: (request: ExternalProjectAuthorizationRequest) => Promise<boolean>
  ): Promise<RegisteredSsisHandle | null> {
    const solution = this.handles.get(solutionId)
    if (!solution || solution.kind !== 'solution') {
      throw new SsisPathViolationError('Solution handle is not registered.')
    }
    validateRawPathSyntax(relativePath, false, this.platform)
    const solutionDir = dirname(solution.canonicalPath)

    // First attempt: strictly contained inside solution root.
    if (!isRootedSyntax(relativePath, this.platform) && !relativePath.split(/[\\/]+/).includes('..')) {
      const resolved = await resolveContainedPath(solution.canonicalRoot, relativePath, this.deps)
      if (!resolved.toLowerCase().endsWith('.dtproj')) {
        throw new SsisPathViolationError('Solution project entry must target a .dtproj file.')
      }
      const st = this.deps.stat ?? (p => stat(p))
      const info = await st(resolved).catch(() => null)
      if (!info || !info.isFile()) {
        throw new SsisPathViolationError('Solution project entry is not a regular file.')
      }
      const key = normalizeProjectKey(projectGuid, resolved, this.platform)
      const handle: RegisteredSsisHandle = {
        id: randomUUID(),
        kind: 'project',
        canonicalRoot: solution.canonicalRoot,
        canonicalPath: resolved,
        projectKey: key,
        isExternal: false,
        parentSolutionId: solutionId
      }
      this.handles.set(handle.id, handle)
      return handle
    }

    // External sibling `.dtproj` outside the solution directory: walk symlinks BEFORE `realpath`,
    // canonicalize, verify regular-file status, and prompt for explicit authorization.
    const candidateAbs = isRootedSyntax(relativePath, this.platform) ? relativePath : resolve(solutionDir, relativePath)
    validateRawPathSyntax(candidateAbs, true, this.platform)
    const extDir = dirname(candidateAbs)
    const fileName = basename(candidateAbs)
    validatePathSegment(fileName)
    if (extname(fileName).toLowerCase() !== '.dtproj') {
      throw new SsisPathViolationError('External solution project must target a .dtproj file.')
    }
    await verifyNoUnsafeSymlinksBeforeRealpath(candidateAbs, this.deps)
    const canonicalExternalRoot = await canonicalizeWorkspaceRoot(extDir, this.deps)
    const canonicalExternalPath = await resolveContainedPath(canonicalExternalRoot, fileName, this.deps)
    const st = this.deps.stat ?? (p => stat(p))
    const extInfo = await st(canonicalExternalPath).catch(() => null)
    if (!extInfo || !extInfo.isFile()) {
      throw new SsisPathViolationError('External solution project is not a regular file.')
    }

    const isActuallyContained = isPathContained(solution.canonicalRoot, canonicalExternalPath, false, this.platform)
    if (!isActuallyContained) {
      const approved = await authorizeExternal({
        projectName,
        relativePath,
        canonicalPath: canonicalExternalPath,
        canonicalRoot: canonicalExternalRoot
      })
      if (!approved) return null
    }

    const key = normalizeProjectKey(projectGuid, canonicalExternalPath, this.platform)
    const handle: RegisteredSsisHandle = {
      id: randomUUID(),
      kind: 'project',
      canonicalRoot: isActuallyContained ? solution.canonicalRoot : canonicalExternalRoot,
      canonicalPath: canonicalExternalPath,
      projectKey: key,
      isExternal: !isActuallyContained,
      parentSolutionId: solutionId
    }
    this.handles.set(handle.id, handle)
    return handle
  }

  /** Registers a newly created project or solution inside an already-authorized root. */
  async registerCreatedHandle(
    kind: 'solution' | 'project',
    rootPath: string,
    filePath: string,
    options: { readonly projectGuid?: string; readonly parentSolutionId?: string } = {}
  ): Promise<RegisteredSsisHandle> {
    const canonicalRoot = await canonicalizeWorkspaceRoot(rootPath, this.deps)
    const canonicalPath = await resolveContainedPath(canonicalRoot, filePath, this.deps)
    const handle: RegisteredSsisHandle = {
      id: randomUUID(),
      kind,
      canonicalRoot,
      canonicalPath,
      ...(kind === 'project' ? { projectKey: normalizeProjectKey(options.projectGuid, canonicalPath, this.platform) } : {}),
      isExternal: false,
      ...(options.parentSolutionId ? { parentSolutionId: options.parentSolutionId } : {})
    }
    this.handles.set(handle.id, handle)
    return handle
  }

  /** Registers a child file (e.g., `.dtsx`, `.conmgr`, `Project.params`, `.cs`) strictly contained in its parent root. */
  async registerContainedFile(parentId: string, relativePath: string): Promise<RegisteredSsisHandle> {
    const parent = this.handles.get(parentId)
    if (!parent) throw new SsisPathViolationError('Parent workspace handle is not registered.')
    const baseDir = parent.kind === 'project' || parent.kind === 'solution' ? dirname(parent.canonicalPath) : parent.canonicalRoot
    const canonicalBase = await canonicalizeWorkspaceRoot(baseDir, this.deps)
    if (!isPathContained(parent.canonicalRoot, canonicalBase, true, this.platform)) {
      throw new SsisPathViolationError('Parent directory escapes workspace root.')
    }
    const canonicalPath = await resolveContainedPath(canonicalBase, relativePath, this.deps)
    if (!isPathContained(parent.canonicalRoot, canonicalPath, false, this.platform)) {
      throw new SsisPathViolationError('File escapes workspace root.')
    }
    const handle: RegisteredSsisHandle = {
      id: randomUUID(),
      kind: 'file',
      canonicalRoot: parent.canonicalRoot,
      canonicalPath,
      isExternal: parent.isExternal,
      parentSolutionId: parent.parentSolutionId ?? parent.id
    }
    this.handles.set(handle.id, handle)
    return handle
  }

  /**
   * Batch-registers child files under a registered parent handle, canonicalizing `baseDir` once per batch
   * and validating each relative path concurrently with identical fail-closed containment checks.
   * Individual paths that violate containment or cannot be inspected safely return `null` at their index.
   */
  async registerContainedFiles(
    parentId: string,
    relativePaths: readonly string[]
  ): Promise<(RegisteredSsisHandle | null)[]> {
    const parent = this.handles.get(parentId)
    if (!parent) throw new SsisPathViolationError('Parent workspace handle is not registered.')
    if (relativePaths.length === 0) return []
    const baseDir = parent.kind === 'project' || parent.kind === 'solution' ? dirname(parent.canonicalPath) : parent.canonicalRoot
    const canonicalBase = await canonicalizeWorkspaceRoot(baseDir, this.deps)
    if (!isPathContained(parent.canonicalRoot, canonicalBase, true, this.platform)) {
      throw new SsisPathViolationError('Parent directory escapes workspace root.')
    }
    const parentSolutionId = parent.parentSolutionId ?? parent.id
    const resolved = await mapBounded(relativePaths, 8, async relativePath => {
      try {
        const canonicalPath = await resolveContainedPathFromCanonicalRoot(canonicalBase, relativePath, this.deps)
        if (!isPathContained(parent.canonicalRoot, canonicalPath, false, this.platform)) {
          return null
        }
        const handle: RegisteredSsisHandle = {
          id: randomUUID(),
          kind: 'file',
          canonicalRoot: parent.canonicalRoot,
          canonicalPath,
          isExternal: parent.isExternal,
          parentSolutionId
        }
        this.handles.set(handle.id, handle)
        return handle
      } catch {
        return null
      }
    })
    return resolved.map(entry => entry ?? null)
  }

  get(id: string): RegisteredSsisHandle | undefined {
    return this.handles.get(id)
  }

  clearWorkspaceHandles(keepIds?: ReadonlySet<string>): void {
    if (!keepIds || keepIds.size === 0) {
      this.handles.clear()
      return
    }
    for (const id of [...this.handles.keys()]) {
      if (!keepIds.has(id)) this.handles.delete(id)
    }
  }

  deleteHandles(ids: Iterable<string>): void {
    for (const id of ids) {
      this.handles.delete(id)
    }
  }

  deleteHandlesForSolution(solutionId: string): void {
    this.handles.delete(solutionId)
    for (const [id, handle] of [...this.handles.entries()]) {
      if (handle.parentSolutionId === solutionId) {
        this.handles.delete(id)
      }
    }
  }

  clearAll(): void {
    this.handles.clear()
    this.folders.clear()
  }

  private async registerEntry(kind: 'solution' | 'project' | 'standalone', candidatePath: string): Promise<RegisteredSsisHandle> {
    validateRawPathSyntax(candidatePath, true, this.platform)
    if (!isRootedSyntax(candidatePath, this.platform) && !isAbsolute(candidatePath)) {
      throw new SsisPathViolationError('Selected path must be absolute.')
    }
    const ext = extname(candidatePath).toLowerCase()
    if (kind === 'solution' && ext !== '.sln' && ext !== '.slnx') {
      throw new SsisPathViolationError('Solution file must end with .sln or .slnx.')
    }
    if (kind === 'project' && ext !== '.dtproj') {
      throw new SsisPathViolationError('Project file must end with .dtproj.')
    }
    if (kind === 'standalone' && ext !== '.dtsx') {
      throw new SsisPathViolationError('Standalone package file must end with .dtsx.')
    }

    const parentDir = dirname(candidatePath)
    const fileName = basename(candidatePath)
    validatePathSegment(fileName)
    let canonicalRoot: string
    try {
      canonicalRoot = await canonicalizeWorkspaceRoot(parentDir, this.deps)
    } catch (error) {
      if (error instanceof SsisPathViolationError && (error.fsCode === 'ENOENT' || error.fsCode === 'ENOTDIR')) {
        throw new SsisPathViolationError(`${fileName}: The file does not exist.`, error.fsCode)
      }
      throw error
    }
    const canonicalPath = await resolveContainedPath(canonicalRoot, fileName, this.deps)
    const st = this.deps.stat ?? (p => stat(p))
    let info
    try {
      info = await st(canonicalPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new SsisPathViolationError(`${fileName}: The file does not exist.`, code)
      }
      throw new SsisPathViolationError('Selected target is not a regular file.', code)
    }
    if (!info.isFile()) {
      throw new SsisPathViolationError('Selected target is not a regular file.')
    }

    const handle: RegisteredSsisHandle = {
      id: randomUUID(),
      kind,
      canonicalRoot,
      canonicalPath,
      ...(kind === 'project' ? { projectKey: normalizeProjectKey(undefined, canonicalPath, this.platform) } : {}),
      isExternal: false
    }
    this.handles.set(handle.id, handle)
    return handle
  }
}

export function normalizeProjectKey(projectGuid: string | undefined, canonicalProjectPath: string, platform: NodeJS.Platform = process.platform): string {
  const cleaned = projectGuid?.trim().replace(/^\{|\}$/g, '').toUpperCase() ?? ''
  if (/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(cleaned)) {
    return cleaned
  }
  return `standalone:${canonicalPathHash(canonicalProjectPath, platform)}`
}

/** Short display label for the renderer (folder/file name only, never a raw authoritative FS token). */
export function displayLocationOf(canonicalPath: string): string {
  const parsed = parse(canonicalPath)
  const parent = basename(dirname(canonicalPath))
  return parent ? `${parent}${sep}${parsed.base}` : parsed.base
}
