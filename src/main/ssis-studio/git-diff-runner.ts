import { spawn, type ChildProcess } from 'node:child_process'
import { access as fsAccess, constants as fsConstants, lstat as fsLstat, open as fsOpen } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  isValidGitRevspec,
  ssisDiffLimits,
  type SsisBranchDiffListResult,
  type SsisDiffFileKind,
  type SsisGitChangedFile,
  type SsisGitDiffContextResult,
  type SsisGitRefItem,
  type SsisGitRemoteInfo,
  type SsisPrDiffResolution
} from '../../shared/ssis-studio/diff.ts'
import { nativeRealpath, SsisPathViolationError, verifyNoUnsafeSymlinksBeforeRealpath } from '../ssis-workspace-registry'
import { killProcessTree } from './script-build-runner'

export const GIT_DIFF_MAX_STDOUT_BYTES = ssisDiffLimits.maxBlobBytes // 32 MiB
export const GIT_DIFF_MAX_STDERR_BYTES = 256 * 1024
export const GIT_DIFF_DEFAULT_TIMEOUT_MS = 15_000
export const GIT_DIFF_FETCH_TIMEOUT_MS = 30_000
export const GIT_DIR_POINTER_MAX_BYTES = 4096

const PR_NUMBER_REGEX = /^[1-9]\d{0,7}$/
const HOST_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const OWNER_REPO_REGEX = /^[A-Za-z0-9._-]{1,100}$/
const SHA_REGEX = /^[0-9a-f]{40}$/i

/** Linear-time DNS host validator (at least two RFC-1123 labels; zero nested regex quantifiers). */
function isValidHostName(host: string): boolean {
  if (!host || host.length > 253) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!HOST_LABEL_REGEX.test(label)) return false
  }
  return true
}

export class SsisGitUntrustedWorkspaceError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'Git and Pull Request diff operations require a Trusted Workspace. Trust this folder or use Local File Diff instead.') {
    super(message)
    this.name = 'SsisGitUntrustedWorkspaceError'
  }
}

export class SsisGitSecurityError extends Error {
  readonly code = 'SSIS_PATH_VIOLATION'
  constructor(message: string) {
    super(message)
    this.name = 'SsisGitSecurityError'
  }
}

export interface GitCommandSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly maxStdoutBytes: number
}

export interface GitCommandResult {
  readonly exitCode: number
  readonly stdout: Buffer
  readonly stderr: string
  readonly timedOut: boolean
}

export interface ParsedPrInput {
  readonly prNumber: number
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
}

export interface GitDiffRunnerOptions {
  readonly isWorkspaceTrusted: (canonicalRoot: string) => Promise<boolean> | boolean
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly execCommand?: (spec: GitCommandSpec) => Promise<GitCommandResult>
  readonly resolveBinary?: (name: 'git' | 'gh', canonicalRoot: string) => Promise<string | null>
  readonly timeoutMs?: number
  readonly fetchTimeoutMs?: number
  readonly allowExternalWorktreeGitDir?: boolean
}

export const HARDENED_LOCAL_GIT_PREFIX: readonly string[] = [
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=',
  '-c', 'core.pager=',
  '-c', 'diff.external=',
  '-c', 'core.autocrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.clean=',
  '-c', 'filter.lfs.process='
]

export const HARDENED_FETCH_GIT_PREFIX: readonly string[] = [
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=',
  '-c', 'core.pager=',
  '-c', 'diff.external=',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.file.allow=never',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.clean=',
  '-c', 'filter.lfs.process='
]

/** Throws if `rev` fails the strict hyphen-safe revspec grammar. */
export function assertValidGitRevspec(rev: string): string {
  const trimmed = rev.trim()
  if (!isValidGitRevspec(trimmed)) {
    throw new SsisGitSecurityError(`Invalid Git revision specification '${rev.slice(0, 64)}'.`)
  }
  return trimmed
}

/** Validates a repository-relative POSIX path for `git cat-file blob <rev>:<relPath>`. */
export function normalizeGitRelativePath(relPath: string): string {
  const normalized = relPath.trim().replace(/\\/g, '/')
  if (!normalized || normalized.length > ssisDiffLimits.maxRelPathChars) {
    throw new SsisGitSecurityError('Git relative file path is empty or too long.')
  }
  if (normalized.startsWith('/') || normalized.startsWith('-') || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw new SsisGitSecurityError('Git relative file path contains prohibited leading or control characters.')
  }
  const segments = normalized.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new SsisGitSecurityError(`Git relative file path contains disallowed segment '${seg}'.`)
    }
  }
  return segments.join('/')
}

export function isUncOrNtDevicePath(candidate: string): boolean {
  const trimmed = candidate.trim()
  return trimmed.startsWith('\\\\')
    || trimmed.startsWith('//')
    || trimmed.startsWith('\\??\\')
    || trimmed.startsWith('/??/')
    || trimmed.startsWith('\\/')
    || trimmed.startsWith('/\\')
    || /^\\\\[?.]\\/.test(trimmed)
}

export function isPathInsideRoot(candidatePath: string, canonicalRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const normCandidate = platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  const normRoot = platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate === normRoot || normCandidate.startsWith(rootWithSep)
}

/**
 * Resolves `git` or `gh` to an absolute executable path strictly from `PATH` directories
 * OUTSIDE `canonicalRoot`, defeating Windows CWD binary/script hijacking (`git.exe`/`git.cmd`/`gh.exe`).
 */
export async function resolveExternalExecutable(
  name: 'git' | 'gh',
  canonicalRoot: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (!rawPath) return null

  const rootReal = await nativeRealpath(canonicalRoot).catch(() => resolve(canonicalRoot))
  const candidates = platform === 'win32' ? [`${name}.exe`] : [name]
  const dirs = rawPath.split(delimiter)

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '')
    // Never search empty, relative (`.`), or UNC PATH entries
    if (!dir || !isAbsolute(dir) || isUncOrNtDevicePath(dir)) continue

    for (const fileName of candidates) {
      const full = join(dir, fileName)
      if (isUncOrNtDevicePath(full)) continue
      try {
        await fsAccess(full, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
        await verifyNoUnsafeSymlinksBeforeRealpath(full, { platform })
        const real = await nativeRealpath(full)
        if (isUncOrNtDevicePath(real)) continue
        const info = await fsLstat(real)
        if (!info.isFile()) continue
        if (isPathInsideRoot(real, rootReal, platform) || isPathInsideRoot(full, rootReal, platform)) {
          // Refuse any executable located inside the workspace root!
          continue
        }
        return real
      } catch {
        // Continue searching remaining PATH entries.
      }
    }
  }

  return null
}

/**
 * Pre-spawn `.git` validation on `<canonicalRoot>/.git`:
 * - Refuses symlinks escaping `canonicalRoot` or pointing to UNC/NT device paths.
 * - For `.git` files (worktree/submodule), parses `gitdir:` strictly, refusing UNC/NT device paths
 *   and arbitrary out-of-root escapes unless canonicalized cleanly to a local directory.
 */
export async function validateWorkspaceGitEntry(
  canonicalRoot: string,
  options: { readonly platform?: NodeJS.Platform; readonly allowExternalWorktreeGitDir?: boolean } = {}
): Promise<{ readonly isGitRepo: boolean; readonly gitDir?: string }> {
  const platform = options.platform ?? process.platform
  const allowExternalWorktree = options.allowExternalWorktreeGitDir ?? true
  if (isUncOrNtDevicePath(canonicalRoot)) {
    throw new SsisGitSecurityError('Refused workspace root on a UNC or NT device path.')
  }
  try {
    await verifyNoUnsafeSymlinksBeforeRealpath(canonicalRoot, { platform })
  } catch (error) {
    if (error instanceof SsisPathViolationError) {
      throw new SsisGitSecurityError(error.message)
    }
    throw error
  }
  const rootReal = await nativeRealpath(canonicalRoot)
  const dotGitPath = join(rootReal, '.git')

  let stats
  try {
    stats = await fsLstat(dotGitPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return { isGitRepo: false }
    }
    throw err
  }

  if (stats.isSymbolicLink()) {
    try {
      await verifyNoUnsafeSymlinksBeforeRealpath(dotGitPath, { platform })
    } catch (error) {
      if (error instanceof SsisPathViolationError) {
        throw new SsisGitSecurityError('Refused .git symlink pointing to a UNC, device, or unreadable target.')
      }
      throw error
    }
    const realTarget = await nativeRealpath(dotGitPath)
    if (isUncOrNtDevicePath(realTarget)) {
      throw new SsisGitSecurityError('Refused .git symlink pointing to a UNC or NT device path.')
    }
    if (!isPathInsideRoot(realTarget, rootReal, platform)) {
      throw new SsisGitSecurityError('Refused .git symlink escaping the workspace root.')
    }
    const targetStat = await fsLstat(realTarget)
    if (!targetStat.isDirectory()) {
      throw new SsisGitSecurityError('Refused .git symlink that does not resolve to a directory.')
    }
    return { isGitRepo: true, gitDir: realTarget }
  }

  if (stats.isDirectory()) {
    return { isGitRepo: true, gitDir: dotGitPath }
  }

  if (stats.isFile()) {
    if (stats.size > GIT_DIR_POINTER_MAX_BYTES) {
      throw new SsisGitSecurityError('Refused oversized .git pointer file.')
    }
    const handle = await fsOpen(dotGitPath, 'r')
    let text = ''
    try {
      const buf = Buffer.alloc(Math.min(stats.size, GIT_DIR_POINTER_MAX_BYTES))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      text = buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }

    const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text)
    if (!match || !match[1]) {
      throw new SsisGitSecurityError('Malformed .git pointer file: missing gitdir directive.')
    }

    const rawGitDir = match[1].trim()
    if (!rawGitDir || /[\x00-\x1f\x7f]/.test(rawGitDir)) {
      throw new SsisGitSecurityError('Malformed .git gitdir path.')
    }
    if (isUncOrNtDevicePath(rawGitDir)) {
      throw new SsisGitSecurityError('Refused .git gitdir pointing to a UNC or NT device path.')
    }

    const resolvedGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(rootReal, rawGitDir)
    if (isUncOrNtDevicePath(resolvedGitDir)) {
      throw new SsisGitSecurityError('Refused .git gitdir resolving to a UNC or NT device path.')
    }

    try {
      await verifyNoUnsafeSymlinksBeforeRealpath(resolvedGitDir, { platform })
    } catch (error) {
      if (error instanceof SsisPathViolationError) {
        throw new SsisGitSecurityError('Refused .git gitdir symlink pointing to a UNC, device, or unreadable target.')
      }
      throw error
    }

    let realGitDir: string
    try {
      realGitDir = await nativeRealpath(resolvedGitDir)
    } catch {
      throw new SsisGitSecurityError('Refused .git gitdir target that does not exist.')
    }

    if (isUncOrNtDevicePath(realGitDir)) {
      throw new SsisGitSecurityError('Refused .git gitdir canonicalizing to a UNC or NT device path.')
    }

    const dirStat = await fsLstat(realGitDir)
    if (!dirStat.isDirectory()) {
      throw new SsisGitSecurityError('Refused .git gitdir target that is not a directory.')
    }

    const insideRoot = isPathInsideRoot(realGitDir, rootReal, platform)
    if (!insideRoot) {
      // Only allow legitimate local worktree/submodule gitdirs (`.git/worktrees/<name>` or `.git/modules/<name>`)
      const posixNorm = realGitDir.replace(/\\/g, '/').toLowerCase()
      const isWorktree = posixNorm.includes('/.git/worktrees/')
      const isSubmodule = posixNorm.includes('/.git/modules/')
      if (!allowExternalWorktree || (!isWorktree && !isSubmodule)) {
        throw new SsisGitSecurityError('Refused .git gitdir escaping outside the workspace root.')
      }

      // Verify HEAD inside external gitdir is a regular file (not a symlink or missing)
      let headStat
      try {
        headStat = await fsLstat(join(realGitDir, 'HEAD'))
      } catch {
        throw new SsisGitSecurityError('Refused external .git gitdir missing a regular HEAD file.')
      }
      if (!headStat.isFile()) {
        throw new SsisGitSecurityError('Refused external .git gitdir whose HEAD is not a regular file.')
      }

      // For worktrees, verify the gitdir back-pointer resolves cleanly back to `<rootReal>/.git`
      if (isWorktree) {
        const backPointerPath = join(realGitDir, 'gitdir')
        let backStat
        try {
          backStat = await fsLstat(backPointerPath)
        } catch {
          throw new SsisGitSecurityError('Refused external worktree gitdir missing a gitdir back-pointer.')
        }
        if (!backStat.isFile() || backStat.size > GIT_DIR_POINTER_MAX_BYTES) {
          throw new SsisGitSecurityError('Refused external worktree gitdir with an invalid back-pointer file.')
        }
        const bpHandle = await fsOpen(backPointerPath, 'r')
        let backRaw = ''
        try {
          const bpBuf = Buffer.alloc(Math.min(backStat.size, GIT_DIR_POINTER_MAX_BYTES))
          const { bytesRead } = await bpHandle.read(bpBuf, 0, bpBuf.length, 0)
          backRaw = bpBuf.subarray(0, bytesRead).toString('utf8').trim()
        } finally {
          await bpHandle.close()
        }
        if (!backRaw || /[\x00-\x1f\x7f]/.test(backRaw) || isUncOrNtDevicePath(backRaw)) {
          throw new SsisGitSecurityError('Refused external worktree gitdir with an unsafe back-pointer.')
        }
        const resolvedBack = isAbsolute(backRaw) ? resolve(backRaw) : resolve(realGitDir, backRaw)
        if (isUncOrNtDevicePath(resolvedBack)) {
          throw new SsisGitSecurityError('Refused external worktree back-pointer resolving to a UNC/device path.')
        }
        try {
          await verifyNoUnsafeSymlinksBeforeRealpath(resolvedBack, { platform })
        } catch (error) {
          if (error instanceof SsisPathViolationError) {
            throw new SsisGitSecurityError('Refused external worktree back-pointer symlink pointing to a UNC/device target.')
          }
          throw error
        }
        let realBack: string
        try {
          realBack = await nativeRealpath(resolvedBack)
        } catch {
          throw new SsisGitSecurityError('Refused external worktree back-pointer that does not resolve.')
        }
        if (isUncOrNtDevicePath(realBack)) {
          throw new SsisGitSecurityError('Refused external worktree back-pointer canonicalizing to a UNC/device path.')
        }
        const expectedDotGit = await nativeRealpath(dotGitPath)
        const same = platform === 'win32'
          ? realBack.toLowerCase() === expectedDotGit.toLowerCase()
          : realBack === expectedDotGit
        if (!same) {
          throw new SsisGitSecurityError('Refused external worktree gitdir whose back-pointer does not match this workspace .git file.')
        }
      }
    }

    return { isGitRepo: true, gitDir: realGitDir }
  }

  throw new SsisGitSecurityError('Unsupported .git entry type in workspace root.')
}

/** Builds a scrubbed environment for `git` (local plumbing or explicit fetch) or `gh`. */
export function buildScrubbedGitEnv(
  canonicalRoot: string,
  mode: 'local' | 'fetch' | 'gh',
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
  ghHost?: string
): NodeJS.ProcessEnv {
  const allowedKeys = platform === 'win32'
    ? ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID']
    : ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'XDG_CONFIG_HOME']

  const scrubbed: NodeJS.ProcessEnv = {}
  for (const key of allowedKeys) {
    const val = baseEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      scrubbed[key] = val
    }
  }

  scrubbed.GIT_CEILING_DIRECTORIES = dirname(canonicalRoot)
  scrubbed.GIT_TERMINAL_PROMPT = '0'
  scrubbed.GIT_OPTIONAL_LOCKS = '0'

  if (mode === 'local') {
    scrubbed.GIT_CONFIG_NOSYSTEM = '1'
    scrubbed.GIT_CONFIG_GLOBAL = platform === 'win32' ? 'NUL' : '/dev/null'
  } else if (mode === 'gh') {
    scrubbed.GH_PROMPT_DISABLED = '1'
    scrubbed.NO_COLOR = '1'
    if (ghHost) {
      scrubbed.GH_HOST = ghHost
    }
  }

  return scrubbed
}

/** Parses a GitHub / GitHub Enterprise PR URL (`https://<host>/<owner>/<repo>/pull/<N>`) or `#<N>`. */
export function parsePrInput(rawInput: string): ParsedPrInput {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > ssisDiffLimits.maxPrInputChars) {
    throw new Error('Enter a pull request URL (https://<host>/<owner>/<repo>/pull/<N>) or #<N>.')
  }

  // Short form: #<N>
  if (trimmed.startsWith('#')) {
    const numStr = trimmed.slice(1).trim()
    if (!PR_NUMBER_REGEX.test(numStr)) {
      throw new Error('Pull request number must be a positive integer (e.g. #42).')
    }
    return { prNumber: Number.parseInt(numStr, 10) }
  }

  // Full HTTPS PR URL: https://<host>/<owner>/<repo>/pull/<N>(/files|/commits|...)?
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid PR link. Expected https://<host>/<owner>/<repo>/pull/<N> or #<N>.')
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only https:// Pull Request links are supported.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Pull Request URL must not contain embedded credentials.')
  }
  const host = parsed.hostname.toLowerCase()
  if (!isValidHostName(host)) {
    throw new Error('Invalid Pull Request host name.')
  }

  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length < 4 || segments[2]?.toLowerCase() !== 'pull') {
    throw new Error('Pull Request URL must match https://<host>/<owner>/<repo>/pull/<N>.')
  }

  const owner = segments[0]!
  const repo = segments[1]!.replace(/\.git$/i, '')
  const numStr = segments[3]!

  if (!OWNER_REPO_REGEX.test(owner) || !OWNER_REPO_REGEX.test(repo)) {
    throw new Error('Pull Request owner or repository name contains invalid characters.')
  }
  if (!PR_NUMBER_REGEX.test(numStr)) {
    throw new Error('Pull Request number must be a positive integer (1–99999999).')
  }

  return {
    prNumber: Number.parseInt(numStr, 10),
    host,
    owner,
    repo
  }
}

/** Parses an SSH (`git@host:owner/repo.git`, `ssh://git@host/owner/repo`) or HTTPS (`https://host/owner/repo.git`) Git remote URL. */
export function parseGitRemoteUrl(rawUrl: string): Omit<SsisGitRemoteInfo, 'name'> | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  // SCP-style SSH: git@host:owner/repo.git
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/\s]+)\/([^\s]+?)(?:\.git)?\/?$/.exec(trimmed)
  if (scp && scp[1] && scp[2] && scp[3]) {
    const host = scp[1].toLowerCase()
    const owner = scp[2]
    const repo = scp[3].replace(/\.git$/i, '')
    if (isValidHostName(host) && OWNER_REPO_REGEX.test(owner) && OWNER_REPO_REGEX.test(repo)) {
      return { host, owner, repo, protocol: 'ssh' }
    }
  }

  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return null
    const host = url.hostname.toLowerCase()
    if (!isValidHostName(host)) return null
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments.length !== 2) return null
    const owner = segments[0]!
    const repo = segments[1]!.replace(/\.git$/i, '')
    if (!OWNER_REPO_REGEX.test(owner) || !OWNER_REPO_REGEX.test(repo)) return null
    return {
      host,
      owner,
      repo,
      protocol: url.protocol === 'ssh:' ? 'ssh' : 'https'
    }
  } catch {
    return null
  }
}

/** Parses `git remote -v` output into unique fetch remotes. */
export function parseGitRemotesOutput(stdout: string): SsisGitRemoteInfo[] {
  const byName = new Map<string, SsisGitRemoteInfo>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9._][A-Za-z0-9._-]*)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
    if (!match) continue
    const [, name, url] = match
    if (!name || !url || byName.has(name)) continue
    const parsed = parseGitRemoteUrl(url)
    if (parsed) {
      byName.set(name, { name, ...parsed })
    }
  }
  return [...byName.values()]
}

/**
 * Strictly matches a parsed PR input against the workspace's configured `git remote -v` remotes.
 * Prevents SSRF by unconditionally refusing any PR URL whose host/owner/repo is not configured locally.
 */
export function matchPrToVerifiedRemote(
  pr: ParsedPrInput,
  remotes: readonly SsisGitRemoteInfo[]
): SsisGitRemoteInfo {
  if (remotes.length === 0) {
    throw new SsisGitSecurityError('No GitHub or GitHub Enterprise remotes are configured in this workspace.')
  }

  if (pr.host && pr.owner && pr.repo) {
    const matched = remotes.find(r =>
      r.host.toLowerCase() === pr.host!.toLowerCase()
      && r.owner.toLowerCase() === pr.owner!.toLowerCase()
      && r.repo.toLowerCase() === pr.repo!.toLowerCase()
    )
    if (!matched) {
      throw new SsisGitSecurityError(
        `PR host/repository '${pr.host}/${pr.owner}/${pr.repo}' does not match any configured Git remote in this workspace.`
      )
    }
    return matched
  }

  // Short form #<N>: prefer `origin`, else the sole configured remote.
  const origin = remotes.find(r => r.name === 'origin')
  if (origin) return origin
  if (remotes.length === 1) return remotes[0]!
  throw new Error('Multiple Git remotes exist in this workspace. Paste the full PR URL so Varia can verify the target repository.')
}

export function inferSsisDiffFileKind(relativePath: string): SsisDiffFileKind | null {
  const lower = relativePath.replace(/\\/g, '/').toLowerCase()
  if (lower.endsWith('.dtsx')) return 'dtsx'
  if (lower.endsWith('.dtproj')) return 'dtproj'
  if (lower.endsWith('.params') || lower === 'project.params' || lower.endsWith('/project.params')) return 'params'
  if (lower.endsWith('.conmgr')) return 'conmgr'
  if (lower.endsWith('.cs') || lower.endsWith('/varia.script.json') || lower === 'varia.script.json') return 'script'
  return null
}

/** Parses `git status --porcelain=v1 -z` into SSIS-relevant changed files. */
export function parsePorcelainStatusZ(buf: Buffer): SsisGitChangedFile[] {
  const tokens = buf.toString('utf8').split('\0')
  const files: SsisGitChangedFile[] = []
  const seen = new Set<string>()

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const pathPart = entry.slice(3).replace(/\\/g, '/')
    let oldPath: string | undefined
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      oldPath = tokens[i + 1]?.replace(/\\/g, '/')
      i++
    }

    const kind = inferSsisDiffFileKind(pathPart)
    if (!kind) continue
    const key = pathPart.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    let status: SsisGitChangedFile['status'] = 'modified'
    if (xy === '??' || xy[0] === 'A' || xy[1] === 'A') status = 'added'
    else if (xy[0] === 'D' || xy[1] === 'D') status = 'removed'
    else if (xy[0] === 'R' || xy[1] === 'R') status = 'renamed'

    files.push({
      relativePath: pathPart,
      fileName: basename(pathPart),
      fileKind: kind,
      status,
      ...(oldPath ? { oldRelativePath: oldPath } : {})
    })
  }

  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

/** Parses `git diff-tree --name-status -r -z` (or `diff-index --name-status -z`) into SSIS-relevant changed files. */
export function parseDiffTreeNameStatusZ(buf: Buffer): SsisGitChangedFile[] {
  const tokens = buf.toString('utf8').split('\0')
  const files: SsisGitChangedFile[] = []

  for (let i = 0; i < tokens.length;) {
    const statusTok = tokens[i++]
    if (!statusTok) break
    const code = statusTok[0]
    let relPath: string | undefined
    let oldPath: string | undefined
    let status: SsisGitChangedFile['status'] = 'modified'

    if (code === 'R' || code === 'C') {
      oldPath = tokens[i++]?.replace(/\\/g, '/')
      relPath = tokens[i++]?.replace(/\\/g, '/')
      status = code === 'R' ? 'renamed' : 'added'
    } else {
      relPath = tokens[i++]?.replace(/\\/g, '/')
      if (code === 'A') status = 'added'
      else if (code === 'D') status = 'removed'
      else status = 'modified'
    }

    if (!relPath) continue
    const kind = inferSsisDiffFileKind(relPath) ?? (oldPath ? inferSsisDiffFileKind(oldPath) : null)
    if (!kind) continue

    files.push({
      relativePath: relPath,
      fileName: basename(relPath),
      fileKind: kind,
      status,
      ...(oldPath ? { oldRelativePath: oldPath } : {})
    })
  }

  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

/** Parses `git for-each-ref --format=%(refname)%09%(refname:short)%09%(objectname)%09%(HEAD)` output. */
export function parseForEachRef(stdout: string): SsisGitRefItem[] {
  const refs: SsisGitRefItem[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [fullName, shortName, sha, headMark] = line.split('\t')
    if (!fullName || !shortName || !sha) continue
    if (shortName.endsWith('/HEAD')) continue

    let kind: SsisGitRefItem['kind'] = 'branch'
    if (fullName.startsWith('refs/remotes/')) kind = 'remote'
    else if (fullName.startsWith('refs/tags/')) kind = 'tag'

    refs.push({
      name: fullName,
      shortName,
      kind,
      sha: sha.trim(),
      ...(headMark?.trim() === '*' ? { isHead: true } : {})
    })
  }
  return refs
}

/**
 * Hardened Electron-Main-only Git & GitHub/GHE PR Diff Runner.
 * Zero shell interpolation, absolute external executable resolution, `.git` lstat/gitdir validation,
 * scrubbed child env, plumbing-only local calls, Workspace Trust enforcement, and process-tree cleanup.
 */
export class GitDiffRunner {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly timeoutMs: number
  private readonly fetchTimeoutMs: number
  private readonly allowExternalWorktreeGitDir: boolean
  private readonly activeChildren = new Map<ChildProcess, () => Promise<void>>()

  constructor(private readonly options: GitDiffRunnerOptions) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.timeoutMs = options.timeoutMs ?? GIT_DIFF_DEFAULT_TIMEOUT_MS
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? GIT_DIFF_FETCH_TIMEOUT_MS
    this.allowExternalWorktreeGitDir = options.allowExternalWorktreeGitDir ?? true
  }

  private async ensureTrusted(canonicalRoot: string): Promise<void> {
    const trusted = await this.options.isWorkspaceTrusted(canonicalRoot)
    if (!trusted) {
      throw new SsisGitUntrustedWorkspaceError()
    }
  }

  private async resolveTool(name: 'git' | 'gh', canonicalRoot: string): Promise<string | null> {
    if (this.options.resolveBinary) {
      const resolved = await this.options.resolveBinary(name, canonicalRoot)
      if (!resolved) return null
      if (isUncOrNtDevicePath(resolved)) {
        throw new SsisGitSecurityError(`Refused ${name} executable on a UNC/device path.`)
      }
      if (isPathInsideRoot(resolved, canonicalRoot, this.platform)) {
        throw new SsisGitSecurityError(`Refused ${name} executable inside workspace root (CWD hijack protection).`)
      }
      return resolved
    }
    return resolveExternalExecutable(name, canonicalRoot, this.platform, this.env)
  }

  private async runCommand(spec: GitCommandSpec): Promise<GitCommandResult> {
    if (this.options.execCommand) {
      return this.options.execCommand(spec)
    }

    return new Promise<GitCommandResult>((resolvePromise, rejectPromise) => {
      const child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env,
        shell: false,
        windowsHide: true,
        // On POSIX, spawn in its own process group so killProcessTree(-pid) terminates git-remote-https/ssh grandchildren.
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      })

      const stdoutChunks: Buffer[] = []
      let stdoutLen = 0
      const stderrChunks: Buffer[] = []
      let stderrLen = 0
      let timedOut = false
      let overflowed = false
      let settled = false
      let killPromise: Promise<void> | undefined

      const finish = (err: Error | null, result?: GitCommandResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.activeChildren.delete(child)
        if (err) rejectPromise(err)
        else resolvePromise(result!)
      }

      const terminateAndForceSettle = (reason: 'timeout' | 'overflow' | 'kill'): Promise<void> => {
        if (reason === 'timeout') timedOut = true
        if (reason === 'overflow') overflowed = true
        killPromise ??= killProcessTree(child, this.platform).catch(() => {})
        return killPromise.finally(() => {
          // If a killed descendant still holds stdio open, destroy streams and force-settle so the Diff UI never hangs.
          try { child.stdout?.destroy() } catch { /* ignore */ }
          try { child.stderr?.destroy() } catch { /* ignore */ }
          if (overflowed) {
            finish(new Error(`Git command output exceeded the ${spec.maxStdoutBytes} byte limit.`))
            return
          }
          finish(null, {
            exitCode: child.exitCode ?? (timedOut ? 124 : 1),
            stdout: Buffer.concat(stdoutChunks, stdoutLen),
            stderr: Buffer.concat(stderrChunks, stderrLen).toString('utf8').trim(),
            timedOut
          })
        })
      }

      this.activeChildren.set(child, () => terminateAndForceSettle('kill'))

      const timer = setTimeout(() => {
        if (settled) return
        void terminateAndForceSettle('timeout')
      }, spec.timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer) => {
        if (overflowed) return
        stdoutLen += chunk.length
        if (stdoutLen > spec.maxStdoutBytes) {
          void terminateAndForceSettle('overflow')
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrLen >= GIT_DIFF_MAX_STDERR_BYTES) return
        const take = Math.min(chunk.length, GIT_DIFF_MAX_STDERR_BYTES - stderrLen)
        stderrChunks.push(chunk.subarray(0, take))
        stderrLen += take
      })

      child.on('error', err => {
        finish(err)
      })

      child.on('close', code => {
        if (overflowed) {
          finish(new Error(`Git command output exceeded the ${spec.maxStdoutBytes} byte limit.`))
          return
        }
        finish(null, {
          exitCode: code ?? (timedOut ? 124 : 1),
          stdout: Buffer.concat(stdoutChunks, stdoutLen),
          stderr: Buffer.concat(stderrChunks, stderrLen).toString('utf8').trim(),
          timedOut
        })
      })
    })
  }

  private async runLocalGit(canonicalRoot: string, args: readonly string[]): Promise<GitCommandResult> {
    await this.ensureTrusted(canonicalRoot)
    const gitCheck = await validateWorkspaceGitEntry(canonicalRoot, {
      platform: this.platform,
      allowExternalWorktreeGitDir: this.allowExternalWorktreeGitDir
    })
    if (!gitCheck.isGitRepo) {
      throw new Error('This workspace folder is not a Git repository.')
    }
    const gitExe = await this.resolveTool('git', canonicalRoot)
    if (!gitExe) {
      throw new Error('Git executable was not found on PATH outside the workspace.')
    }

    const res = await this.runCommand({
      command: gitExe,
      args: [...HARDENED_LOCAL_GIT_PREFIX, ...args],
      cwd: canonicalRoot,
      env: buildScrubbedGitEnv(canonicalRoot, 'local', this.platform, this.env),
      timeoutMs: this.timeoutMs,
      maxStdoutBytes: GIT_DIFF_MAX_STDOUT_BYTES
    })

    if (res.timedOut) {
      throw new Error('Git command timed out after 15 seconds.')
    }
    return res
  }

  /** Inspects the workspace's Git repository state, refs, remotes, and changed SSIS files. */
  async getContext(canonicalRoot: string, baseRef?: string): Promise<SsisGitDiffContextResult> {
    const trusted = await this.options.isWorkspaceTrusted(canonicalRoot)
    if (!trusted) {
      return {
        isGitRepo: false,
        trusted: false,
        gitAvailable: false,
        ghAvailable: false,
        refs: [],
        remotes: [],
        changedFiles: [],
        notice: 'Workspace is in Restricted Mode. Trust this folder for Git & PR diff, or use Local File Diff offline.'
      }
    }

    const gitCheck = await validateWorkspaceGitEntry(canonicalRoot, {
      platform: this.platform,
      allowExternalWorktreeGitDir: this.allowExternalWorktreeGitDir
    })
    if (!gitCheck.isGitRepo) {
      return {
        isGitRepo: false,
        trusted: true,
        gitAvailable: !!(await this.resolveTool('git', canonicalRoot)),
        ghAvailable: false,
        refs: [],
        remotes: [],
        changedFiles: [],
        notice: 'Not a Git repository. Use Local File Diff to compare any two SSIS files offline.'
      }
    }

    const gitExe = await this.resolveTool('git', canonicalRoot)
    if (!gitExe) {
      return {
        isGitRepo: true,
        trusted: true,
        gitAvailable: false,
        ghAvailable: false,
        refs: [],
        remotes: [],
        changedFiles: [],
        notice: 'Git was not found on PATH outside this workspace.'
      }
    }

    const ghExe = await this.resolveTool('gh', canonicalRoot).catch(() => null)

    const [headRes, branchRes, refsRes, remoteRes] = await Promise.all([
      this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']),
      this.runLocalGit(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
      this.runLocalGit(canonicalRoot, ['for-each-ref', '--format=%(refname)%09%(refname:short)%09%(objectname)%09%(HEAD)', 'refs/heads', 'refs/remotes', 'refs/tags']),
      this.runLocalGit(canonicalRoot, ['remote', '-v'])
    ])

    const headSha = headRes.exitCode === 0 ? headRes.stdout.toString('utf8').trim() : undefined
    const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.toString('utf8').trim() : undefined
    const currentBranch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : undefined
    const refs = refsRes.exitCode === 0 ? parseForEachRef(refsRes.stdout.toString('utf8')) : []
    const remotes = remoteRes.exitCode === 0 ? parseGitRemotesOutput(remoteRes.stdout.toString('utf8')) : []

    let changedFiles: SsisGitChangedFile[] = []
    if (baseRef && baseRef !== 'HEAD') {
      const validBase = assertValidGitRevspec(baseRef)
      const diffIdx = await this.runLocalGit(canonicalRoot, ['diff-index', '--name-status', '-z', '--end-of-options', validBase, '--'])
      if (diffIdx.exitCode === 0) {
        changedFiles = parseDiffTreeNameStatusZ(diffIdx.stdout)
      }
    } else {
      const statusRes = await this.runLocalGit(canonicalRoot, ['status', '--porcelain=v1', '-z'])
      if (statusRes.exitCode === 0) {
        changedFiles = parsePorcelainStatusZ(statusRes.stdout)
      }
    }

    return {
      isGitRepo: true,
      trusted: true,
      gitAvailable: true,
      ghAvailable: !!ghExe,
      ...(currentBranch ? { currentBranch } : {}),
      ...(headSha ? { headSha } : {}),
      refs,
      remotes,
      changedFiles
    }
  }

  /** Lists changed SSIS files between any two branches/refs (Mode B, zero checkout, optional merge-base). */
  async listBranchDiffFiles(
    canonicalRoot: string,
    baseRef: string,
    headRef: string,
    useMergeBase = true
  ): Promise<SsisBranchDiffListResult> {
    const validBase = assertValidGitRevspec(baseRef)
    const validHead = assertValidGitRevspec(headRef)

    const [baseRes, headRes] = await Promise.all([
      this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', `${validBase}^{commit}`]),
      this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', `${validHead}^{commit}`])
    ])

    if (baseRes.exitCode !== 0) {
      throw new Error(`Base revision '${validBase}' could not be resolved in this Git repository.`)
    }
    if (headRes.exitCode !== 0) {
      throw new Error(`Head revision '${validHead}' could not be resolved in this Git repository.`)
    }

    const baseSha = baseRes.stdout.toString('utf8').trim()
    const headSha = headRes.stdout.toString('utf8').trim()

    let mergeBaseSha: string | undefined
    let effectiveBaseSha = baseSha
    if (useMergeBase) {
      const mbRes = await this.runLocalGit(canonicalRoot, ['merge-base', '--end-of-options', baseSha, headSha])
      if (mbRes.exitCode === 0) {
        const mb = mbRes.stdout.toString('utf8').trim()
        if (SHA_REGEX.test(mb)) {
          mergeBaseSha = mb
          effectiveBaseSha = mb
        }
      }
    }

    const diffTree = await this.runLocalGit(canonicalRoot, ['diff-tree', '--name-status', '-r', '-z', '--end-of-options', effectiveBaseSha, headSha, '--'])
    if (diffTree.exitCode !== 0) {
      throw new Error(diffTree.stderr || 'Failed to compute changed files between branches.')
    }

    return {
      baseRef: validBase,
      headRef: validHead,
      useMergeBase,
      baseSha,
      headSha,
      effectiveBaseSha,
      ...(mergeBaseSha ? { mergeBaseSha } : {}),
      changedFiles: parseDiffTreeNameStatusZ(diffTree.stdout)
    }
  }

  /**
   * Mode C — Explicit user-triggered GitHub / GitHub Enterprise PR Link resolution.
   * Verifies host/owner/repo strictly against configured `git remote -v` (zero SSRF),
   * resolves metadata via `gh` when available, fetches missing PR commits into `FETCH_HEAD`
   * without touching local branches or working tree, and lists changed SSIS files.
   */
  async resolvePullRequestDiff(
    canonicalRoot: string,
    prInput: string,
    baseRefOverride?: string
  ): Promise<SsisPrDiffResolution> {
    await this.ensureTrusted(canonicalRoot)
    const gitCheck = await validateWorkspaceGitEntry(canonicalRoot, {
      platform: this.platform,
      allowExternalWorktreeGitDir: this.allowExternalWorktreeGitDir
    })
    if (!gitCheck.isGitRepo) {
      throw new Error('Open a Git repository workspace before loading a Pull Request diff.')
    }

    const parsedPr = parsePrInput(prInput)
    const remoteRes = await this.runLocalGit(canonicalRoot, ['remote', '-v'])
    if (remoteRes.exitCode !== 0) {
      throw new Error('Could not inspect configured Git remotes.')
    }
    const remotes = parseGitRemotesOutput(remoteRes.stdout.toString('utf8'))
    const matchedRemote = matchPrToVerifiedRemote(parsedPr, remotes)

    let title = `PR #${parsedPr.prNumber}`
    let url = `https://${matchedRemote.host}/${matchedRemote.owner}/${matchedRemote.repo}/pull/${parsedPr.prNumber}`
    let baseRef = baseRefOverride ? assertValidGitRevspec(baseRefOverride) : ''
    let headRef = `pull/${parsedPr.prNumber}`
    let baseSha = ''
    let headSha = ''
    let state: string | undefined
    let author: string | undefined
    let resolvedVia: 'gh' | 'gitFetch' = 'gitFetch'

    // Step 1: Try absolute `gh` binary outside canonicalRoot (zero tokens stored in Varia)
    const ghExe = await this.resolveTool('gh', canonicalRoot).catch(() => null)
    if (ghExe) {
      const ghResult = await this.runCommand({
        command: ghExe,
        args: [
          'pr', 'view', String(parsedPr.prNumber),
          '--repo', `${matchedRemote.owner}/${matchedRemote.repo}`,
          '--json', 'number,title,url,baseRefName,headRefName,baseRefOid,headRefOid,state,author'
        ],
        cwd: canonicalRoot,
        env: buildScrubbedGitEnv(canonicalRoot, 'gh', this.platform, this.env, matchedRemote.host),
        timeoutMs: this.timeoutMs,
        maxStdoutBytes: 2 * 1024 * 1024
      }).catch(() => null)

      if (ghResult && !ghResult.timedOut && ghResult.exitCode === 0) {
        try {
          const parsed = JSON.parse(ghResult.stdout.toString('utf8')) as {
            title?: string
            url?: string
            baseRefName?: string
            headRefName?: string
            baseRefOid?: string
            headRefOid?: string
            state?: string
            author?: { login?: string }
          }
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
          if (typeof parsed.url === 'string' && parsed.url.startsWith('https://')) url = parsed.url
          if (!baseRef && typeof parsed.baseRefName === 'string' && isValidGitRevspec(parsed.baseRefName)) {
            baseRef = parsed.baseRefName
          }
          if (typeof parsed.headRefName === 'string' && parsed.headRefName.trim()) {
            headRef = parsed.headRefName.trim()
          }
          if (typeof parsed.baseRefOid === 'string' && SHA_REGEX.test(parsed.baseRefOid)) {
            baseSha = parsed.baseRefOid
          }
          if (typeof parsed.headRefOid === 'string' && SHA_REGEX.test(parsed.headRefOid)) {
            headSha = parsed.headRefOid
          }
          if (typeof parsed.state === 'string') state = parsed.state
          if (typeof parsed.author?.login === 'string') author = parsed.author.login
          resolvedVia = 'gh'
        } catch {
          // Fall back cleanly to hardened git fetch if gh JSON could not be parsed.
        }
      }
    }

    const gitExe = await this.resolveTool('git', canonicalRoot)
    if (!gitExe) {
      throw new Error('Git executable was not found on PATH outside the workspace.')
    }

    // Step 2: Ensure PR head commit is available locally via FETCH_HEAD (never touching local branches/working tree)
    const hasLocalCommit = async (sha: string): Promise<boolean> => {
      if (!sha || !SHA_REGEX.test(sha)) return false
      const check = await this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])
      return check.exitCode === 0
    }

    if (!(await hasLocalCommit(headSha))) {
      const fetchRes = await this.runCommand({
        command: gitExe,
        args: [...HARDENED_FETCH_GIT_PREFIX, 'fetch', '--no-tags', '--', matchedRemote.name, `refs/pull/${parsedPr.prNumber}/head`],
        cwd: canonicalRoot,
        env: buildScrubbedGitEnv(canonicalRoot, 'fetch', this.platform, this.env),
        timeoutMs: this.fetchTimeoutMs,
        maxStdoutBytes: 2 * 1024 * 1024
      })
      if (fetchRes.timedOut) {
        throw new Error(`Fetching PR #${parsedPr.prNumber} from '${matchedRemote.name}' timed out after 30 seconds.`)
      }
      if (fetchRes.exitCode !== 0) {
        throw new Error(fetchRes.stderr || `Could not fetch refs/pull/${parsedPr.prNumber}/head from remote '${matchedRemote.name}'.`)
      }

      const fetchHead = await this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', 'FETCH_HEAD^{commit}'])
      if (fetchHead.exitCode !== 0) {
        throw new Error(`Fetched PR #${parsedPr.prNumber}, but FETCH_HEAD could not be resolved to a commit.`)
      }
      headSha = fetchHead.stdout.toString('utf8').trim()
    }

    // Step 3: Ensure base commit is present locally (without creating/moving local branches)
    if (baseRefOverride) {
      const validOverride = assertValidGitRevspec(baseRefOverride)
      const ovRes = await this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', `${validOverride}^{commit}`])
      if (ovRes.exitCode !== 0) {
        throw new Error(`Base branch override '${validOverride}' could not be resolved locally.`)
      }
      baseRef = validOverride
      baseSha = ovRes.stdout.toString('utf8').trim()
    } else if (!(await hasLocalCommit(baseSha))) {
      const candidates: string[] = []
      if (baseRef) {
        candidates.push(`${matchedRemote.name}/${baseRef}`, baseRef)
      }
      candidates.push(`${matchedRemote.name}/HEAD`, `${matchedRemote.name}/main`, `${matchedRemote.name}/master`, 'main', 'master', 'HEAD')

      for (const cand of candidates) {
        if (!isValidGitRevspec(cand)) continue
        const r = await this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', `${cand}^{commit}`])
        if (r.exitCode === 0) {
          baseSha = r.stdout.toString('utf8').trim()
          if (!baseRef) baseRef = cand
          break
        }
      }

      // If gh told us the exact baseRefName and it isn't local yet, fetch it cleanly into FETCH_HEAD
      if (!(await hasLocalCommit(baseSha)) && baseRef && isValidGitRevspec(baseRef)) {
        const fetchBase = await this.runCommand({
          command: gitExe,
          args: [...HARDENED_FETCH_GIT_PREFIX, 'fetch', '--no-tags', '--', matchedRemote.name, `refs/heads/${baseRef}`],
          cwd: canonicalRoot,
          env: buildScrubbedGitEnv(canonicalRoot, 'fetch', this.platform, this.env),
          timeoutMs: this.fetchTimeoutMs,
          maxStdoutBytes: 2 * 1024 * 1024
        })
        if (!fetchBase.timedOut && fetchBase.exitCode === 0) {
          const fh = await this.runLocalGit(canonicalRoot, ['rev-parse', '--verify', '--end-of-options', 'FETCH_HEAD^{commit}'])
          if (fh.exitCode === 0) {
            baseSha = fh.stdout.toString('utf8').trim()
          }
        }
      }
    }

    if (!baseSha || !SHA_REGEX.test(baseSha)) {
      throw new Error('Could not resolve the Pull Request base commit locally. Specify a base branch or fetch the remote.')
    }

    const mbRes = await this.runLocalGit(canonicalRoot, ['merge-base', '--end-of-options', baseSha, headSha])
    const mergeBaseSha = mbRes.exitCode === 0 && SHA_REGEX.test(mbRes.stdout.toString('utf8').trim())
      ? mbRes.stdout.toString('utf8').trim()
      : baseSha

    const diffTree = await this.runLocalGit(canonicalRoot, ['diff-tree', '--name-status', '-r', '-z', '--end-of-options', mergeBaseSha, headSha, '--'])
    if (diffTree.exitCode !== 0) {
      throw new Error(diffTree.stderr || `Failed to list changed SSIS files for PR #${parsedPr.prNumber}.`)
    }

    return {
      prNumber: parsedPr.prNumber,
      title,
      url,
      host: matchedRemote.host,
      owner: matchedRemote.owner,
      repo: matchedRemote.repo,
      remoteName: matchedRemote.name,
      baseRef: baseRef || baseSha.slice(0, 8),
      headRef,
      baseSha,
      headSha,
      mergeBaseSha,
      ...(state ? { state } : {}),
      ...(author ? { author } : {}),
      resolvedVia,
      changedFiles: parseDiffTreeNameStatusZ(diffTree.stdout)
    }
  }

  /**
   * Reads a file blob at `<rev>:<relPath>` using low-level `git cat-file blob` (never textconv/smudge filters).
   * Returns `null` when the file does not exist in that revision (added/removed file).
   */
  async readBlobAtRev(canonicalRoot: string, rev: string, relPath: string): Promise<Buffer | null> {
    const validRev = assertValidGitRevspec(rev)
    const cleanPath = normalizeGitRelativePath(relPath)

    const res = await this.runLocalGit(canonicalRoot, ['cat-file', 'blob', `${validRev}:${cleanPath}`])
    if (res.exitCode !== 0) {
      // Missing path at this revision (file added in after, or deleted in after) -> absent side
      if (res.stderr.includes('exists on disk, but not in')
        || res.stderr.includes('does not exist in')
        || res.stderr.includes('Not a valid object name')
        || res.stderr.includes('path ')
        || res.exitCode === 128) {
        return null
      }
      throw new Error(res.stderr || `Could not read '${cleanPath}' at revision '${validRev}'.`)
    }
    return res.stdout
  }

  /** Terminates all running git/gh child processes cleanly (called in BOTH `resetRendererState` and `will-quit`). */
  async killAll(): Promise<void> {
    const terminators = [...this.activeChildren.values()]
    this.activeChildren.clear()
    await Promise.allSettled(terminators.map(terminate => terminate()))
  }
}

/** Computes a workspace-relative POSIX path from an absolute path strictly contained in `canonicalRoot`. */
export function toGitRelativePath(canonicalRoot: string, containedAbsolutePath: string): string {
  const rel = relative(canonicalRoot, containedAbsolutePath).replace(/\\/g, '/')
  return normalizeGitRelativePath(rel)
}
