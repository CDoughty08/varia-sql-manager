import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { open as fsOpen, readdir as fsReaddir, stat as fsStat } from 'node:fs/promises'
import { dirname, extname, relative, sep } from 'node:path'
import { canonicalizeWorkspaceRoot, nativeRealpath, resolveContainedChild, resolveContainedPath } from '../ssis-workspace-registry'
import {
  ssisScriptBuildLimits,
  ssisScriptBuildRequestSchema,
  ssisScriptTierBBuildRequestSchema,
  type SsisScriptBuildDiagnostic,
  type SsisScriptBuildRequest,
  type SsisScriptBuildResult,
  type SsisScriptTierBBuildRequest
} from '../../shared/ssis-studio/scripts.ts'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'

/** Linked scripts can request a default version without declaring one in the manifest. */
export function tierAReferenceNote(target: SsisTargetServerVersion, staged: { readonly targetBand: string; readonly missingReferences: readonly string[] }): string | undefined {
  const expected = target === 'SQLServer2019' ? '15.0' : target === 'SQLServer2025' ? '17.0' : '16.0'
  const version = target.replace('SQLServer', 'SQL Server ')
  const band = staged.targetBand || expected
  const fallback = band !== expected
    ? `SSIS ${expected} references for ${version} were unavailable. This local build uses SSIS ${band} references.`
    : undefined
  if (!staged.missingReferences?.length) return fallback
  const missing = `SSIS ${band} is missing ${staged.missingReferences.join(', ')}. Install ${version} Integration Services or provide matching reference assemblies.`
  return fallback ? `${fallback} ${missing}` : missing
}

export interface ScriptBuildCommandSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export interface ScriptBuildMemoKeyParts {
  readonly sourcePath: string
  readonly sourceContentHash: string
  readonly sharedLibsContentHash: string
  readonly vstaProjectName: string
  readonly bindingHash: string
  readonly targetServerVersion: string
  readonly tier: 'tierA' | 'tierB'
  readonly runtimeDeployment: 'frameworkDependent' | 'selfContained'
}

/**
 * Computes the deterministic composite SHA-256 memoization key for multi-package `.ispac` script builds.
 * Strictly incorporates `(sourcePath, sourceContentHash, sharedLibsContentHash, vstaProjectName, bindingHash,
 * targetServerVersion, tier, runtimeDeployment)` so two tasks in the same package, different binding maps,
 * or different target server bands (`SQLServer2019` vs `SQLServer2022`/`2025`) never collide.
 */
export function computeScriptBuildMemoKey(parts: ScriptBuildMemoKeyParts): string {
  const payload = JSON.stringify([
    parts.sourcePath.replace(/\\/g, '/').toLowerCase(),
    parts.sourceContentHash,
    parts.sharedLibsContentHash,
    parts.vstaProjectName,
    parts.bindingHash,
    parts.targetServerVersion,
    parts.tier,
    parts.runtimeDeployment
  ])
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

const hashSkippedDirs = new Set(['.git', 'bin', 'obj', 'node_modules'])
const MAX_HASH_VISITED_DIRS = 512
const MAX_HASH_SINGLE_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB per source/csproj/manifest file
const MAX_HASH_TOTAL_BYTES = 16 * 1024 * 1024 // 16 MiB cumulative across script + shared libs

function normalizeVisitedDirKey(absPath: string): string {
  return process.platform === 'linux' ? absPath : absPath.toLowerCase()
}

async function readBoundedUtf8ForHash(
  absPath: string,
  remainingBudget: number
): Promise<{ readonly text: string; readonly bytesRead: number }> {
  const maxBytes = Math.min(MAX_HASH_SINGLE_FILE_BYTES, remainingBudget)
  if (maxBytes <= 0) {
    throw new Error(`Script source tree exceeded maximum ${MAX_HASH_TOTAL_BYTES} byte hashing budget.`)
  }
  const handle = await fsOpen(absPath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error('Expected a regular file while hashing script sources.')
    }
    if (info.size > MAX_HASH_SINGLE_FILE_BYTES) {
      throw new Error(`Script source file exceeds maximum ${MAX_HASH_SINGLE_FILE_BYTES} byte hashing limit.`)
    }
    if (info.size > remainingBudget) {
      throw new Error(`Script source tree exceeded maximum ${MAX_HASH_TOTAL_BYTES} byte hashing budget.`)
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > maxBytes) {
      throw new Error(`Script source file exceeded bounded ${maxBytes} byte hashing limit during read.`)
    }
    return {
      text: buf.subarray(0, total).toString('utf8').replace(/\r\n/g, '\n'),
      bytesRead: total
    }
  } finally {
    await handle.close()
  }
}

async function collectSortedFilesForHash(
  canonicalRoot: string,
  baseDir: string,
  currentDir: string,
  depth: number,
  predicate: (relFromBase: string, fileName: string) => boolean,
  out: Array<{ rel: string; abs: string }>,
  visitedDirs: Set<string>
): Promise<void> {
  if (depth > 32 || visitedDirs.size >= MAX_HASH_VISITED_DIRS) throw new Error('Script inputs exceed the directory traversal limit.')
  const dirKey = normalizeVisitedDirKey(currentDir)
  if (visitedDirs.has(dirKey)) return
  visitedDirs.add(dirKey)

  const entries = await fsReaddir(currentDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    if (hashSkippedDirs.has(entry.name.toLowerCase())) continue
    const child = await resolveContainedChild(canonicalRoot, currentDir, entry.name)
    if (child.isDirectory) {
      await collectSortedFilesForHash(canonicalRoot, baseDir, child.canonicalPath, depth + 1, predicate, out, visitedDirs)
    } else if (child.isFile) {
      const relFromBase = relative(baseDir, child.canonicalPath).replace(/\\/g, '/')
      if (predicate(relFromBase, entry.name)) {
        // 512 source files plus the script manifest or shared library project file.
        if (out.length >= 513) throw new Error('Script inputs exceed the file hashing limit.')
        out.push({ rel: relFromBase, abs: child.canonicalPath })
      }
    }
  }
}

/**
 * Computes deterministic SHA-256 content hashes for an externalized/linked script folder
 * (`sourceContentHash`, excluding generated `*.g.cs` in linked folders) and all solution-local shared libraries
 * declared in `varia.script.json` (`sharedLibsContentHash`), strictly enforced within `canonicalRoot`
 * with symlink-cycle protection and bounded per-file / cumulative byte budgets.
 */
export async function hashScriptSourceTree(
  rootPath: string,
  sourcePath: string,
  linked = true
): Promise<{ readonly sourceContentHash: string; readonly sharedLibsContentHash: string }> {
  const canonicalRoot = await canonicalizeWorkspaceRoot(rootPath)
  const scriptDir = await resolveContainedPath(canonicalRoot, sourcePath)
  const visitedDirs = new Set<string>()
  const sourceFiles: Array<{ rel: string; abs: string }> = []
  await collectSortedFilesForHash(
    canonicalRoot,
    scriptDir,
    scriptDir,
    0,
    (rel, name) => {
      const lower = name.toLowerCase()
      if (lower === 'varia.script.json') return true
      if (extname(lower) !== '.cs') return false
      return !linked || !rel.toLowerCase().endsWith('.g.cs')
    },
    sourceFiles,
    visitedDirs
  )
  sourceFiles.sort((a, b) => a.rel.localeCompare(b.rel, 'en'))

  let remainingBytes = MAX_HASH_TOTAL_BYTES
  const srcHash = createHash('sha256')
  let sharedLibraries: Array<{ path?: string }> = []
  for (const file of sourceFiles) {
    const { text, bytesRead } = await readBoundedUtf8ForHash(file.abs, remainingBytes)
    remainingBytes -= bytesRead
    srcHash.update(file.rel, 'utf8').update('\0').update(text, 'utf8').update('\0')
    if (file.rel.toLowerCase() === 'varia.script.json') {
      try {
        const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as { sharedLibraries?: Array<{ path?: string }> }
        if (Array.isArray(parsed.sharedLibraries)) sharedLibraries = parsed.sharedLibraries
      } catch {
        // Ignore malformed manifest here; staging validates strictly.
      }
    }
  }

  const libsHash = createHash('sha256')
  const normalizedLibs = sharedLibraries
    .map(l => typeof l?.path === 'string' ? l.path.trim() : '')
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'en'))

  for (const libPath of normalizedLibs) {
    const resolvedLib = await resolveContainedPath(canonicalRoot, libPath).catch(() => null)
    if (!resolvedLib) continue
    const libStat = await fsStat(resolvedLib).catch(() => null)
    if (!libStat) continue
    const libDir = libStat.isDirectory() ? resolvedLib : dirname(resolvedLib)
    const libFiles: Array<{ rel: string; abs: string }> = []
    await collectSortedFilesForHash(
      canonicalRoot,
      libDir,
      libDir,
      0,
      (_rel, name) => {
        const ext = extname(name).toLowerCase()
        return ext === '.cs' || ext === '.csproj'
      },
      libFiles,
      new Set<string>()
    )
    libFiles.sort((a, b) => a.rel.localeCompare(b.rel, 'en'))
    libsHash.update(libPath.replace(/\\/g, '/'), 'utf8').update('\0')
    for (const f of libFiles) {
      const { text: content, bytesRead } = await readBoundedUtf8ForHash(f.abs, remainingBytes)
      remainingBytes -= bytesRead
      libsHash.update(f.rel, 'utf8').update('\0').update(content, 'utf8').update('\0')
    }
  }

  return {
    sourceContentHash: srcHash.digest('hex'),
    sharedLibsContentHash: libsHash.digest('hex')
  }
}

export interface ScriptBuildRunnerOptions {
  readonly isWorkspaceTrusted: (workspaceRoot: string) => Promise<boolean>
  readonly dotnetCommand?: string
  readonly platform?: NodeJS.Platform
  readonly baseEnv?: NodeJS.ProcessEnv
  /** Optional override for tests (e.g. running a Node mock child process instead of dotnet). */
  readonly resolveSpawn?: (phase: 'restore' | 'build' | 'publish', spec: ScriptBuildCommandSpec) => { command: string; args: readonly string[] }
  /** Grace period (ms) between SIGTERM and SIGKILL on POSIX process-group kill. */
  readonly posixKillGraceMs?: number
}

const commonEnvAllowlist = new Set([
  'PATH',
  'HOME',
  'TMP',
  'TMPDIR',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'DOTNET_ROOT',
  'DOTNET_ROOT_X64',
  'DOTNET_ROOT_ARM64',
  'DOTNET_MULTILEVEL_LOOKUP',
  'NUGET_PACKAGES',
  'NUGET_HTTP_CACHE_PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy'
])

const windowsEnvAllowlist = new Set([
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS'
])

const forcedSafeEnv: Readonly<Record<string, string>> = {
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
  DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
  MSBUILDDISABLENODEREUSE: '1',
  DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER: '1',
  DOTNET_USE_POLLING_FILE_WATCHER: '1'
}

/**
 * Builds a strictly scrubbed environment for `dotnet restore` / `dotnet build` child processes.
 * Only minimal OS + .NET SDK + proxy variables are retained; all cloud/SQL/Varia secrets and
 * runtime injection hooks (`DOTNET_STARTUP_HOOKS`, `LD_PRELOAD`, `NODE_OPTIONS`, etc.) are stripped.
 */
export function buildScrubbedBuildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {}
  const isWin = platform === 'win32'

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    const allowed = isWin
      ? (commonEnvAllowlist.has(upper) || commonEnvAllowlist.has(key) || windowsEnvAllowlist.has(upper))
      : commonEnvAllowlist.has(key)
    if (!allowed) continue
    scrubbed[key] = value
  }

  for (const [key, value] of Object.entries(forcedSafeEnv)) {
    scrubbed[key] = value
  }

  return scrubbed
}

/**
 * Constructs hardened MSBuild flags for Tier A `dotnet restore` and `dotnet build` invocations.
 * Disables ambient `Directory.Build.props`/`Directory.Build.targets`, Roslyn analyzers, and
 * persistent MSBuild/VBCSCompiler server nodes unless `allowCustomTargets` is explicitly opted in.
 */
export function buildHardenedMsBuildFlags(allowCustomTargets = false): string[] {
  const flags: string[] = [
    '-nodeReuse:false',
    '/p:RunAnalyzers=false',
    '/p:RunAnalyzersDuringBuild=false',
    '/p:UseSharedCompilation=false'
  ]
  if (!allowCustomTargets) {
    flags.push(
      '/p:ImportDirectoryBuildProps=false',
      '/p:ImportDirectoryBuildTargets=false',
      '/p:ImportDirectoryPackagesProps=false'
    )
  }
  return flags
}

export function buildRestoreArgs(
  projectFilePath: string,
  nuGetConfigPath: string,
  allowCustomTargets = false,
  runtimeIdentifier?: string
): string[] {
  return [
    'restore',
    projectFilePath,
    '--configfile',
    nuGetConfigPath,
    ...(runtimeIdentifier ? ['--runtime', runtimeIdentifier] : []),
    '--nologo',
    ...buildHardenedMsBuildFlags(allowCustomTargets)
  ]
}

export function buildCompileArgs(projectFilePath: string, allowCustomTargets = false): string[] {
  return [
    'build',
    projectFilePath,
    '--configuration',
    'Release',
    '--no-restore',
    '--nologo',
    ...buildHardenedMsBuildFlags(allowCustomTargets)
  ]
}

/**
 * Constructs hardened `dotnet publish` flags for Tier B self-contained `win-x64` single-file
 * worker builds, preserving all MSBuild hardening flags (`ImportDirectoryBuildProps=false`, etc.).
 */
export function buildSelfContainedPublishArgs(projectFilePath: string, allowCustomTargets = false): string[] {
  return [
    'publish',
    projectFilePath,
    '--configuration',
    'Release',
    '--runtime',
    'win-x64',
    '--self-contained',
    'true',
    '/p:PublishSingleFile=true',
    '/p:IncludeNativeLibrariesForSelfExtract=true',
    '--no-restore',
    '--nologo',
    ...buildHardenedMsBuildFlags(allowCustomTargets)
  ]
}

const msbuildDiagLineRegex = /^(?:(?<file>.+?)\((?<line>\d+)(?:,(?<col>\d+))?\)|MSBUILD)\s*:\s*(?<severity>error|warning)\s+(?<code>[A-Za-z]+\d+)\s*:\s*(?<message>.+)$/

export function parseMsBuildDiagnostics(output: string): SsisScriptBuildDiagnostic[] {
  const diagnostics: SsisScriptBuildDiagnostic[] = []
  const seen = new Set<string>()

  for (const rawLine of output.split(/\r?\n/)) {
    if (diagnostics.length >= ssisScriptBuildLimits.maxDiagnostics) break
    const line = rawLine.trim()
    if (!line) continue
    const match = msbuildDiagLineRegex.exec(line)
    if (!match?.groups) continue

    const severity = match.groups.severity.toLowerCase() === 'warning' ? 'warning' : 'error'
    const code = match.groups.code
    const file = match.groups.file?.trim()
    const lineNo = match.groups.line ? Number.parseInt(match.groups.line, 10) : undefined
    const colNo = match.groups.col ? Number.parseInt(match.groups.col, 10) : undefined
    const message = match.groups.message.replace(/\s+\[[^\]]+\]\s*$/, '').trim()
    const dedupeKey = `${severity}|${code}|${file ?? ''}|${lineNo ?? ''}|${colNo ?? ''}|${message}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    diagnostics.push({
      severity,
      code,
      ...(file ? { file } : {}),
      ...(lineNo !== undefined && Number.isFinite(lineNo) ? { line: lineNo } : {}),
      ...(colNo !== undefined && Number.isFinite(colNo) ? { column: colNo } : {}),
      message
    })
  }

  return diagnostics
}

interface ActiveBuild {
  readonly buildId: string
  readonly projectId?: string
  child: ChildProcess | null
  cancelled: boolean
  timedOut: boolean
  killPromise?: Promise<void>
  forceSettle?: () => void
}

interface PhaseOutcome {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly capturedBytes: number
  readonly truncated: boolean
  readonly spawnError?: string
}

async function isContainedWithinStaging(stagingDir: string, candidatePath: string, platform: NodeJS.Platform): Promise<boolean> {
  const compare = (p: string): string => platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p
  // Fail closed: require realpath on BOTH stagingDir and candidatePath (refusing missing files,
  // dangling symlinks, or symlinks escaping stagingDir) and verify the target is a regular file.
  let canonicalStage: string
  let canonicalCandidate: string
  try {
    canonicalStage = await nativeRealpath(stagingDir)
    canonicalCandidate = await nativeRealpath(candidatePath)
    const stageStats = await fsStat(canonicalStage)
    const candidateStats = await fsStat(canonicalCandidate)
    if (!stageStats.isDirectory() || !candidateStats.isFile()) {
      return false
    }
  } catch {
    return false
  }
  const normStage = compare(canonicalStage.endsWith(sep) ? canonicalStage : canonicalStage + sep)
  const normCand = compare(canonicalCandidate)
  return normCand.startsWith(normStage)
}

/**
 * Kills a child process and its entire descendant process tree:
 * - Windows: `taskkill /T /F /PID <pid>` (with fallback `child.kill('SIGKILL')`).
 * - POSIX: process-group kill `process.kill(-pid, 'SIGTERM')` followed by bounded `SIGKILL`.
 */
export async function killProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  posixGraceMs = 250
): Promise<void> {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    return
  }

  const exitPromise = new Promise<void>(resolveExit => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit()
      return
    }
    child.once('exit', () => resolveExit())
    child.once('close', () => resolveExit())
  })

  if (platform === 'win32') {
    await new Promise<void>(resolveKill => {
      let settled = false
      const done = (): void => { if (!settled) { settled = true; resolveKill() } }
      try {
        const killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true
        })
        const guard = setTimeout(() => {
          try { killer.kill('SIGKILL') } catch { /* ignore */ }
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          done()
        }, 5000)
        guard.unref()
        killer.once('error', () => {
          clearTimeout(guard)
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          done()
        })
        killer.once('close', () => {
          clearTimeout(guard)
          done()
        })
      } catch {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        done()
      }
    })
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }

    let graceTimer: NodeJS.Timeout | undefined
    const gracePromise = new Promise<'timeout'>(resolveGrace => {
      graceTimer = setTimeout(() => resolveGrace('timeout'), Math.max(10, posixGraceMs))
      graceTimer.unref()
    })
    const winner = await Promise.race([exitPromise.then(() => 'exited' as const), gracePromise])
    if (graceTimer) clearTimeout(graceTimer)

    if (winner === 'timeout' && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
    }
  }

  // Wait briefly for the child 'exit'/'close' event to settle cleanly.
  let settleTimer: NodeJS.Timeout | undefined
  await Promise.race([
    exitPromise,
    new Promise<void>(resolveWait => {
      settleTimer = setTimeout(resolveWait, 2000)
      settleTimer.unref()
    })
  ])
  if (settleTimer) clearTimeout(settleTimer)
}

/**
 * Main-process Tier A SSIS script build runner.
 * Enforces Workspace Trust, runs strictly from Electron Main (never `Varia.Backend`), scrubs the
 * child environment, applies MSBuild hardening flags, enforces bounded output & timeouts, and kills
 * full process trees on cancel or app `will-quit`.
 */
const MAX_PRE_CANCELLED_BUILDS = 512

export class ScriptBuildRunner {
  private readonly active = new Map<string, ActiveBuild>()
  private readonly pending = new Map<string, string | undefined>()
  private readonly preCancelledIds = new Set<string>()
  private readonly platform: NodeJS.Platform
  private readonly dotnetCommand: string
  private readonly posixKillGraceMs: number
  private disposed = false
  private killEpoch = 0

  constructor(private readonly options: ScriptBuildRunnerOptions) {
    this.platform = options.platform ?? process.platform
    this.dotnetCommand = options.dotnetCommand ?? 'dotnet'
    this.posixKillGraceMs = options.posixKillGraceMs ?? 250
  }

  get activeCount(): number {
    return this.active.size
  }

  private rememberPreCancelled(buildId: string): void {
    this.preCancelledIds.delete(buildId)
    this.preCancelledIds.add(buildId)
    if (this.preCancelledIds.size > MAX_PRE_CANCELLED_BUILDS) {
      const oldest = this.preCancelledIds.keys().next().value
      if (oldest !== undefined) this.preCancelledIds.delete(oldest)
    }
  }

  private consumePreCancelled(buildId: string): boolean {
    return this.preCancelledIds.delete(buildId)
  }

  async runTierABuild(rawRequest: SsisScriptBuildRequest): Promise<SsisScriptBuildResult> {
    const startedAt = Date.now()
    const request = ssisScriptBuildRequestSchema.parse(rawRequest)
    const startKillEpoch = this.killEpoch

    if (this.disposed || this.consumePreCancelled(request.buildId)) {
      return {
        ok: false,
        buildId: request.buildId,
        code: 'BUILD_CANCELLED',
        error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
        cancelled: true,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: []
      }
    }

    this.pending.set(request.buildId, request.projectId)
    try {
      // Hard RCE boundary: untrusted workspaces can NEVER run dotnet restore or dotnet build.
      let trusted = false
      try {
        trusted = await this.options.isWorkspaceTrusted(request.workspaceRoot)
      } catch {
        trusted = false
      }
      if (this.disposed || this.killEpoch !== startKillEpoch || this.consumePreCancelled(request.buildId)) {
        this.consumePreCancelled(request.buildId)
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_CANCELLED',
          error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
          cancelled: true,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }
      if (!trusted) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'WORKSPACE_UNTRUSTED',
          error: 'Cannot build SSIS scripts in Restricted (Untrusted) Mode. Trust this workspace folder first.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      // Defense-in-depth: ensure staged project & NuGet.config stay strictly contained inside stagingDir.
      const projectInStage = await isContainedWithinStaging(request.stagingDir, request.projectFilePath, this.platform)
      const nugetInStage = await isContainedWithinStaging(request.stagingDir, request.nuGetConfigPath, this.platform)
      if (this.disposed || this.killEpoch !== startKillEpoch || this.consumePreCancelled(request.buildId)) {
        this.consumePreCancelled(request.buildId)
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_CANCELLED',
          error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
          cancelled: true,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }
      if (!projectInStage || !nugetInStage) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_FAILED',
          error: 'Staged script project or NuGet.config path escapes the ephemeral staging directory.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      if (this.active.has(request.buildId)) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_FAILED',
          error: 'A script build with this buildId is already running.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      const entry: ActiveBuild = {
        buildId: request.buildId,
        ...(request.projectId ? { projectId: request.projectId } : {}),
        child: null,
        cancelled: false,
        timedOut: false
      }
      this.active.set(request.buildId, entry)
      this.pending.delete(request.buildId)

      const timeoutMs = request.timeoutMs ?? ssisScriptBuildLimits.defaultBuildTimeoutMs
      const deadlineAt = startedAt + timeoutMs
      const env = buildScrubbedBuildEnv(this.options.baseEnv ?? process.env, this.platform)
      const allowCustom = request.allowCustomTargets === true

      const stdoutChunks: string[] = []
      const stderrChunks: string[] = []
      let remainingOutputBytes: number = ssisScriptBuildLimits.maxOutputBytes
      let truncated = false
      let finalExitCode: number | null = 0

      try {
        const phases: Array<{ name: 'restore' | 'build'; args: string[] }> = []
        if (!request.skipRestore) {
          phases.push({
            name: 'restore',
            args: buildRestoreArgs(request.projectFilePath, request.nuGetConfigPath, allowCustom)
          })
        }
        phases.push({
          name: 'build',
          args: buildCompileArgs(request.projectFilePath, allowCustom)
        })

        for (const phase of phases) {
          if (entry.cancelled || this.disposed) {
            entry.cancelled = true
            break
          }
          const remainingMs = deadlineAt - Date.now()
          if (remainingMs <= 0) {
            entry.timedOut = true
            break
          }

          const spec: ScriptBuildCommandSpec = {
            command: this.dotnetCommand,
            args: phase.args,
            cwd: request.stagingDir,
            env
          }
          const outcome = await this.executePhase(entry, phase.name, spec, remainingMs, remainingOutputBytes)
          if (outcome.stdout) stdoutChunks.push(outcome.stdout)
          if (outcome.stderr) stderrChunks.push(outcome.stderr)
          remainingOutputBytes = Math.max(0, remainingOutputBytes - outcome.capturedBytes)
          if (outcome.truncated) truncated = true
          finalExitCode = outcome.exitCode

          if (outcome.spawnError) {
            const combinedStdout = stdoutChunks.join('')
            const combinedStderr = stderrChunks.join('')
            return {
              ok: false,
              buildId: request.buildId,
              code: 'BUILD_SPAWN_ERROR',
              error: `Could not launch ${this.dotnetCommand}: ${outcome.spawnError}`,
              exitCode: outcome.exitCode,
              durationMs: Date.now() - startedAt,
              stdout: combinedStdout,
              stderr: combinedStderr,
              outputTruncated: truncated,
              diagnostics: parseMsBuildDiagnostics(`${combinedStdout}\n${combinedStderr}`)
            }
          }

          if (entry.cancelled || entry.timedOut || outcome.exitCode !== 0) {
            break
          }
        }
      } finally {
        this.active.delete(request.buildId)
      }

      const stdout = stdoutChunks.join('')
      const stderr = stderrChunks.join('')
      const diagnostics = parseMsBuildDiagnostics(`${stdout}\n${stderr}`)
      const durationMs = Date.now() - startedAt

      if (entry.timedOut) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_TIMEOUT',
          error: `SSIS script build exceeded the ${Math.round(timeoutMs / 1000)} s timeout and was terminated.`,
          exitCode: finalExitCode,
          timedOut: true,
          durationMs,
          stdout,
          stderr,
          outputTruncated: truncated,
          diagnostics
        }
      }

      if (entry.cancelled) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_CANCELLED',
          error: 'SSIS script build was canceled.',
          exitCode: finalExitCode,
          cancelled: true,
          durationMs,
          stdout,
          stderr,
          outputTruncated: truncated,
          diagnostics
        }
      }

      if (finalExitCode !== 0) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_FAILED',
          error: `SSIS script build failed with exit code ${finalExitCode ?? 'unknown'}.`,
          exitCode: finalExitCode,
          durationMs,
          stdout,
          stderr,
          outputTruncated: truncated,
          diagnostics
        }
      }

      return {
        ok: true,
        buildId: request.buildId,
        exitCode: 0,
        durationMs,
        stdout,
        stderr,
        outputTruncated: truncated,
        diagnostics
      }
    } finally {
      this.pending.delete(request.buildId)
    }
  }

  /**
   * Executes a Workspace-Trust-gated Tier B (modern .NET Script Proxy) build for the staged worker `.csproj`
   * (and optionally the thin `net472` shim glue `.csproj`) under the exact same scrubbed environment,
   * staging containment checks, MSBuild hardening flags, output cap, and process-tree kill guarantees as Tier A.
   */
  async runTierBBuild(rawRequest: SsisScriptTierBBuildRequest): Promise<SsisScriptBuildResult> {
    const startedAt = Date.now()
    const request = ssisScriptTierBBuildRequestSchema.parse(rawRequest)
    const startKillEpoch = this.killEpoch

    if (this.disposed || this.consumePreCancelled(request.buildId)) {
      return {
        ok: false,
        buildId: request.buildId,
        code: 'BUILD_CANCELLED',
        error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
        cancelled: true,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: []
      }
    }

    this.pending.set(request.buildId, request.projectId)
    try {
      let trusted = false
      try {
        trusted = await this.options.isWorkspaceTrusted(request.workspaceRoot)
      } catch {
        trusted = false
      }
      if (this.disposed || this.killEpoch !== startKillEpoch || this.consumePreCancelled(request.buildId)) {
        this.consumePreCancelled(request.buildId)
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_CANCELLED',
          error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
          cancelled: true,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }
      if (!trusted) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'WORKSPACE_UNTRUSTED',
          error: 'Cannot build Tier B SSIS scripts in Restricted (Untrusted) Mode. Trust this workspace folder first.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      const workerInStage = await isContainedWithinStaging(request.stagingDir, request.workerProjectFilePath, this.platform)
      const nugetInStage = await isContainedWithinStaging(request.stagingDir, request.nuGetConfigPath, this.platform)
      const shouldBuildShim = Boolean(request.buildShim && request.shimProjectFilePath)
      const shimInStage = shouldBuildShim
        ? await isContainedWithinStaging(request.stagingDir, request.shimProjectFilePath!, this.platform)
        : true
      if (this.disposed || this.killEpoch !== startKillEpoch || this.consumePreCancelled(request.buildId)) {
        this.consumePreCancelled(request.buildId)
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_CANCELLED',
          error: this.disposed ? 'Script build runner is shutting down.' : 'SSIS script build was canceled.',
          cancelled: true,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }
      if (!workerInStage || !nugetInStage || !shimInStage) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_FAILED',
          error: 'Staged Tier B project or NuGet.config path escapes the ephemeral staging directory.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      if (this.active.has(request.buildId)) {
        return {
          ok: false,
          buildId: request.buildId,
          code: 'BUILD_FAILED',
          error: 'A script build with this buildId is already running.',
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          diagnostics: []
        }
      }

      const entry: ActiveBuild = {
        buildId: request.buildId,
        ...(request.projectId ? { projectId: request.projectId } : {}),
        child: null,
        cancelled: false,
        timedOut: false
      }
      this.active.set(request.buildId, entry)
      this.pending.delete(request.buildId)

    const timeoutMs = request.timeoutMs ?? ssisScriptBuildLimits.defaultBuildTimeoutMs
    const deadlineAt = startedAt + timeoutMs
    const env = buildScrubbedBuildEnv(this.options.baseEnv ?? process.env, this.platform)
    const allowCustom = request.allowCustomTargets === true

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let remainingOutputBytes: number = ssisScriptBuildLimits.maxOutputBytes
    let truncated = false
    let finalExitCode: number | null = 0

    try {
      const isSelfContained = request.runtimeDeployment === 'selfContained'
      const phases: Array<{ name: 'restore' | 'build' | 'publish'; args: string[] }> = []

      if (!request.skipRestore) {
        phases.push({
          name: 'restore',
          args: buildRestoreArgs(
            request.workerProjectFilePath,
            request.nuGetConfigPath,
            allowCustom,
            isSelfContained ? 'win-x64' : undefined
          )
        })
      }
      phases.push(
        isSelfContained
          ? {
              name: 'publish',
              args: buildSelfContainedPublishArgs(request.workerProjectFilePath, allowCustom)
            }
          : {
              name: 'build',
              args: buildCompileArgs(request.workerProjectFilePath, allowCustom)
            }
      )

      if (shouldBuildShim && request.shimProjectFilePath) {
        if (!request.skipRestore) {
          phases.push({
            name: 'restore',
            args: buildRestoreArgs(request.shimProjectFilePath, request.nuGetConfigPath, allowCustom)
          })
        }
        phases.push({
          name: 'build',
          args: buildCompileArgs(request.shimProjectFilePath, allowCustom)
        })
      }

      for (const phase of phases) {
        if (entry.cancelled || this.disposed) {
          entry.cancelled = true
          break
        }
        const remainingMs = deadlineAt - Date.now()
        if (remainingMs <= 0) {
          entry.timedOut = true
          break
        }

        const spec: ScriptBuildCommandSpec = {
          command: this.dotnetCommand,
          args: phase.args,
          cwd: request.stagingDir,
          env
        }
        const outcome = await this.executePhase(entry, phase.name, spec, remainingMs, remainingOutputBytes)
        if (outcome.stdout) stdoutChunks.push(outcome.stdout)
        if (outcome.stderr) stderrChunks.push(outcome.stderr)
        remainingOutputBytes = Math.max(0, remainingOutputBytes - outcome.capturedBytes)
        if (outcome.truncated) truncated = true
        finalExitCode = outcome.exitCode

        if (outcome.spawnError) {
          const combinedStdout = stdoutChunks.join('')
          const combinedStderr = stderrChunks.join('')
          return {
            ok: false,
            buildId: request.buildId,
            code: 'BUILD_SPAWN_ERROR',
            error: `Could not launch ${this.dotnetCommand}: ${outcome.spawnError}`,
            exitCode: outcome.exitCode,
            durationMs: Date.now() - startedAt,
            stdout: combinedStdout,
            stderr: combinedStderr,
            outputTruncated: truncated,
            diagnostics: parseMsBuildDiagnostics(`${combinedStdout}\n${combinedStderr}`)
          }
        }

        if (entry.cancelled || entry.timedOut || outcome.exitCode !== 0) {
          break
        }
      }
    } finally {
      this.active.delete(request.buildId)
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')
    const diagnostics = parseMsBuildDiagnostics(`${stdout}\n${stderr}`)
    const durationMs = Date.now() - startedAt

    if (entry.timedOut) {
      return {
        ok: false,
        buildId: request.buildId,
        code: 'BUILD_TIMEOUT',
        error: `Tier B SSIS script build exceeded the ${Math.round(timeoutMs / 1000)} s timeout and was terminated.`,
        exitCode: finalExitCode,
        timedOut: true,
        durationMs,
        stdout,
        stderr,
        outputTruncated: truncated,
        diagnostics
      }
    }

    if (entry.cancelled) {
      return {
        ok: false,
        buildId: request.buildId,
        code: 'BUILD_CANCELLED',
        error: 'Tier B SSIS script build was canceled.',
        exitCode: finalExitCode,
        cancelled: true,
        durationMs,
        stdout,
        stderr,
        outputTruncated: truncated,
        diagnostics
      }
    }

    if (finalExitCode !== 0) {
      return {
        ok: false,
        buildId: request.buildId,
        code: 'BUILD_FAILED',
        error: `Tier B SSIS script build failed with exit code ${finalExitCode ?? 'unknown'}.`,
        exitCode: finalExitCode,
        durationMs,
        stdout,
        stderr,
        outputTruncated: truncated,
        diagnostics
      }
    }

    return {
      ok: true,
      buildId: request.buildId,
      exitCode: 0,
      durationMs,
      stdout,
      stderr,
      outputTruncated: truncated,
      diagnostics
    }
    } finally {
      this.pending.delete(request.buildId)
    }
  }

  /** Cancels a single running or pre-start build and terminates its entire child process tree. */
  async cancel(buildId: string): Promise<boolean> {
    const entry = this.active.get(buildId)
    if (!entry) {
      this.rememberPreCancelled(buildId)
      return this.pending.has(buildId)
    }
    entry.cancelled = true
    if (entry.child) {
      const child = entry.child
      entry.killPromise ??= killProcessTree(child, this.platform, this.posixKillGraceMs)
      await entry.killPromise
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      entry.forceSettle?.()
    }
    return true
  }

  /** Kills active and pending builds belonging to the specified projects without affecting other open solutions. */
  async killForProjects(projectIds: Iterable<string>): Promise<number> {
    const targetIds = new Set(projectIds)
    if (targetIds.size === 0) return 0
    let killed = 0
    for (const [buildId, projectId] of [...this.pending.entries()]) {
      if (projectId && targetIds.has(projectId)) {
        this.rememberPreCancelled(buildId)
        killed++
      }
    }
    const matching = [...this.active.values()].filter(entry => entry.projectId !== undefined && targetIds.has(entry.projectId))
    await Promise.allSettled(matching.map(async entry => {
      killed++
      entry.cancelled = true
      if (entry.child) {
        const child = entry.child
        entry.killPromise ??= killProcessTree(child, this.platform, this.posixKillGraceMs)
        await entry.killPromise
        try { child.stdout?.destroy() } catch { /* ignore */ }
        try { child.stderr?.destroy() } catch { /* ignore */ }
        entry.forceSettle?.()
      }
    }))
    return killed
  }

  /** Kills all active and pending build process trees unconditionally (called on `will-quit` and renderer reset). */
  async killAll(markDisposed = false): Promise<void> {
    this.killEpoch++
    if (markDisposed) {
      this.disposed = true
    }
    for (const buildId of [...this.pending.keys()]) {
      this.rememberPreCancelled(buildId)
    }
    const entries = [...this.active.values()]
    await Promise.allSettled(entries.map(async entry => {
      entry.cancelled = true
      if (entry.child) {
        const child = entry.child
        entry.killPromise ??= killProcessTree(child, this.platform, this.posixKillGraceMs)
        await entry.killPromise
        try { child.stdout?.destroy() } catch { /* ignore */ }
        try { child.stderr?.destroy() } catch { /* ignore */ }
        entry.forceSettle?.()
      }
    }))
  }

  private executePhase(
    entry: ActiveBuild,
    phase: 'restore' | 'build' | 'publish',
    spec: ScriptBuildCommandSpec,
    timeoutMs: number,
    maxOutputBytes: number = ssisScriptBuildLimits.maxOutputBytes
  ): Promise<PhaseOutcome> {
    return new Promise(resolveOutcome => {
      const resolved = this.options.resolveSpawn
        ? this.options.resolveSpawn(phase, spec)
        : { command: spec.command, args: spec.args }

      let child: ChildProcess
      try {
        child = spawn(resolved.command, [...resolved.args], {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // On POSIX, spawn in its own process group so killProcessTree(-pid) terminates the full descendant tree.
          detached: this.platform !== 'win32'
        })
      } catch (error) {
        resolveOutcome({
          exitCode: null,
          stdout: '',
          stderr: '',
          capturedBytes: 0,
          truncated: false,
          spawnError: error instanceof Error ? error.message : String(error)
        })
        return
      }

      entry.child = child
      let capturedBytes = 0
      let truncated = false
      const outBufs: Buffer[] = []
      const errBufs: Buffer[] = []
      let settled = false

      const appendChunk = (target: Buffer[], chunk: Buffer): void => {
        if (chunk.length === 0) return
        if (capturedBytes >= maxOutputBytes) {
          truncated = true
          return
        }
        const remaining = maxOutputBytes - capturedBytes
        if (chunk.length > remaining) {
          target.push(chunk.subarray(0, remaining))
          capturedBytes += remaining
          truncated = true
        } else {
          target.push(chunk)
          capturedBytes += chunk.length
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => appendChunk(outBufs, chunk))
      child.stderr?.on('data', (chunk: Buffer) => appendChunk(errBufs, chunk))

      const terminateAndForceSettle = (): void => {
        entry.killPromise ??= killProcessTree(child, this.platform, this.posixKillGraceMs)
        void entry.killPromise.finally(() => {
          // If a killed child tree left stdio descriptors open, destroy them and force finish so executePhase never hangs.
          try { child.stdout?.destroy() } catch { /* ignore */ }
          try { child.stderr?.destroy() } catch { /* ignore */ }
          finish(child.exitCode)
        })
      }

      const timer = setTimeout(() => {
        if (settled) return
        entry.timedOut = true
        terminateAndForceSettle()
      }, Math.max(10, timeoutMs))
      timer.unref()

      const finish = (exitCode: number | null, spawnError?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (entry.child === child) {
          entry.child = null
          entry.forceSettle = undefined
        }
        resolveOutcome({
          exitCode,
          stdout: Buffer.concat(outBufs).toString('utf8'),
          stderr: Buffer.concat(errBufs).toString('utf8'),
          capturedBytes,
          truncated,
          spawnError
        })
      }

      entry.forceSettle = () => finish(child.exitCode)

      child.once('error', error => finish(null, error.message))
      child.once('close', code => finish(code))

      // Handle a cancel/killAll that raced before spawn returned.
      if (entry.cancelled || this.disposed) {
        entry.cancelled = true
        terminateAndForceSettle()
      }
    })
  }
}
