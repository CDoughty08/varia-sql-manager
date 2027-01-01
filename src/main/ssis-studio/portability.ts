import { createHash, randomBytes } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import { scriptLangLimits, type ScriptLangFileInput } from '../../shared/ssis-lang-host/methods'
import {
  SSIS_TARGET_AUTO_ID,
  ssisExecutionListTargetsSchema,
  ssisExecutionSelectTargetSchema,
  ssisPortabilityAnalyzeSchema,
  ssisTierBMigrationApplySchema,
  ssisTierBMigrationPreviewSchema,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityAnalyzeInput,
  type SsisPortabilityReport,
  type SsisTierBMigrationApplyInput,
  type SsisTierBMigrationApplyResult,
  type SsisTierBMigrationPreview,
  type SsisTierBMigrationPreviewInput
} from '../../shared/ssis-studio/portability.ts'
import type { ScriptLangSupervisor } from '../ssis-lang-host'
import type { SsisRecentStore } from '../ssis-recent'
import { canonicalizeWorkspaceRoot, resolveContainedChild, resolveContainedPath } from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { SsisExecutionRouter } from './execution-router'
import type { SsisStudioSessionService } from './session'
import { asFailure } from './failure'

export class SsisPortabilityUntrustedError extends Error {
  readonly code = 'SSIS_UNTRUSTED_WORKSPACE'
  constructor(message = 'This SSIS workspace is in Restricted Mode. Trust the workspace folder before applying Tier B script migrations.') {
    super(message)
    this.name = 'SsisPortabilityUntrustedError'
  }
}

export interface SsisPortabilityServiceDeps {
  readonly session: Pick<
    SsisStudioSessionService,
    'resolvePackageTarget' | 'resolveConnectionProject' | 'invokeBackend'
  > & Partial<Pick<SsisStudioSessionService, 'refreshProjectSummary' | 'getOpenSessionEntries'>>
  readonly recent?: Pick<SsisRecentStore, 'executionTarget' | 'setExecutionTarget'>
  readonly router: SsisExecutionRouter
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly scriptLang?: Pick<ScriptLangSupervisor, 'request'>
}

export interface SsisStudioPortabilityIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly portability: SsisPortabilityService
}

const skippedFolders = new Set(['.git', 'bin', 'obj', 'node_modules'])
const maxEnumerateDepth = 16
const maxManifestBytes = 1024 * 1024
const maxPreviewTokens = 32
const previewTokenTtlMs = 15 * 60 * 1000

interface PreviewSnapshotRecord {
  readonly projectId: string
  readonly canonicalRoot: string
  readonly sourcePath: string
  readonly canMigrate: boolean
  readonly fileHashes: ReadonlyMap<string, string>
  readonly createdAtMs: number
}

function isGeneratedScriptFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  return lower.endsWith('.g.cs') || lower === 'bufferwrapper.cs' || lower === 'componentwrapper.cs'
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

interface ScriptManifestHint {
  readonly kind?: 'scriptTask' | 'scriptComponent'
  readonly componentRole?: 'transform' | 'source' | 'destination'
  readonly readOnlyVariables?: readonly string[]
  readonly readWriteVariables?: readonly string[]
  readonly manifestHash?: string
}

async function readManifestHint(canonicalRoot: string, resolvedSourceDir: string): Promise<ScriptManifestHint> {
  const candidatePath = join(resolvedSourceDir, 'varia.script.json')
  let preInfo
  try {
    preInfo = await lstat(candidatePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {}
    throw error
  }
  if (preInfo.isSymbolicLink()) {
    throw new Error('Refusing to read symlinked varia.script.json manifest.')
  }
  if (!preInfo.isFile()) {
    throw new Error('varia.script.json must be a regular file.')
  }
  if (preInfo.size > maxManifestBytes) {
    throw new Error(`varia.script.json exceeds the ${maxManifestBytes} byte limit.`)
  }

  const candidateRel = relative(canonicalRoot, candidatePath).replace(/\\/g, '/')
  const resolvedManifest = await resolveContainedPath(canonicalRoot, candidateRel)
  const info = await lstat(resolvedManifest)
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxManifestBytes) {
    throw new Error('Refusing to read invalid or oversized varia.script.json manifest.')
  }

  const raw = await readFile(resolvedManifest, 'utf8')
  const manifestHash = sha256Hex(raw)
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const kind = parsed.kind === 'scriptComponent' ? 'scriptComponent'
      : parsed.kind === 'scriptTask' ? 'scriptTask'
        : undefined
    const roleRaw = typeof parsed.componentRole === 'string' ? parsed.componentRole.toLowerCase() : undefined
    const componentRole = roleRaw === 'source' || roleRaw === 'destination' || roleRaw === 'transform'
      ? roleRaw
      : undefined
    const toStringList = (v: unknown): readonly string[] | undefined => Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256).slice(0, 256)
      : undefined
    return {
      ...(kind ? { kind } : {}),
      ...(componentRole ? { componentRole } : {}),
      ...(toStringList(parsed.readOnlyVariables) ? { readOnlyVariables: toStringList(parsed.readOnlyVariables) } : {}),
      ...(toStringList(parsed.readWriteVariables) ? { readWriteVariables: toStringList(parsed.readWriteVariables) } : {}),
      manifestHash
    }
  } catch {
    return { manifestHash }
  }
}

async function collectScriptSourceFiles(
  canonicalRoot: string,
  resolvedSourceDir: string
): Promise<{ readonly files: readonly ScriptLangFileInput[]; readonly hashes: Map<string, string> }> {
  const dirInfo = await lstat(resolvedSourceDir)
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error('Script sourcePath must resolve to a regular directory inside the workspace.')
  }

  const files: ScriptLangFileInput[] = []
  const hashes = new Map<string, string>()
  let totalChars = 0

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxEnumerateDepth) {
      throw new Error(`Script directory nesting exceeds the maximum depth of ${maxEnumerateDepth}.`)
    }
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link '${entry.name}' inside script folder.`)
      }
      // Skip real `.git`/build dirs before resolveContainedChild so validatePathSegment('.git') never throws on legitimate repos.
      if (skippedFolders.has(entry.name.toLowerCase())) {
        const skipInfo = await lstat(join(dir, entry.name))
        if (skipInfo.isSymbolicLink()) {
          throw new Error(`Refusing to follow symbolic link '${entry.name}' inside script folder.`)
        }
        if (skipInfo.isDirectory()) continue
      }
      const child = await resolveContainedChild(canonicalRoot, dir, entry.name, {}, { rejectSymlinks: true })
      if (child.isDirectory) {
        await walk(child.canonicalPath, depth + 1)
        continue
      }
      if (!child.isFile) continue
      const ext = extname(entry.name).toLowerCase()
      if (ext !== '.cs' && ext !== '.vb') continue

      const rel = relative(resolvedSourceDir, child.canonicalPath).replace(/\\/g, '/')
      if (!rel || rel === '..' || rel.startsWith('../') || isGeneratedScriptFile(rel)) continue
      if (files.length >= scriptLangLimits.maxFilesPerSession) {
        throw new Error(`Script folder exceeds the maximum of ${scriptLangLimits.maxFilesPerSession} source files for Tier B migration.`)
      }
      if (child.size > scriptLangLimits.maxFileChars * 4) {
        throw new Error(`Script file '${rel}' exceeds the maximum supported size for Tier B migration.`)
      }
      const content = await readFile(child.canonicalPath, 'utf8')
      if (content.length > scriptLangLimits.maxFileChars) {
        throw new Error(`Script file '${rel}' exceeds the ${scriptLangLimits.maxFileChars} character limit for Tier B migration.`)
      }
      if (totalChars + content.length > scriptLangLimits.maxTotalChars) {
        throw new Error(`Script folder exceeds the ${scriptLangLimits.maxTotalChars} total character limit for Tier B migration.`)
      }
      totalChars += content.length
      files.push({ relativePath: rel, content })
      hashes.set(rel, sha256Hex(content))
    }
  }

  await walk(resolvedSourceDir, 0)
  return { files, hashes }
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false
  }
  return true
}

/**
 * Main-process orchestrator for Phase 8A SSIS Portability Analyzer & Tier A -> Tier B migration:
 * - `analyzePackage`: 100% offline, zero-COM, safe in Restricted (Untrusted) Mode; supplies the
 *   selected execution target's live capabilities to `ssisStudio.portability.analyze`.
 * - `previewTierBMigration`: Reads externalized C#/VB script files safely within workspace bounds
 *   (no symlink traversal, fail-closed bounds), invokes `scriptLang.migrateTierB`, and binds the
 *   preview to a Main-held SHA-256 snapshot token.
 * - `applyTierBMigration`: Workspace-Trust-gated; verifies the preview token (`canMigrate === true`)
 *   and current on-disk SHA-256 hashes match the preview snapshot before mutating workspace files.
 */
export class SsisPortabilityService {
  private readonly previewTokens = new Map<string, PreviewSnapshotRecord>()

  constructor(private readonly deps: SsisPortabilityServiceDeps) {}

  listTargets(forceRefresh = false): Promise<SsisExecutionTargetsSnapshot> {
    return this.deps.router.listTargets({ forceRefresh })
  }

  private solutionPath(solutionId: string): string {
    const entry = this.deps.session.getOpenSessionEntries?.().find(item => item.solutionId === solutionId)
    if (!entry) throw new Error('This solution is no longer open.')
    return entry.path
  }

  restoreTarget(solutionId: string): Promise<SsisExecutionTargetsSnapshot> {
    const saved = this.deps.recent?.executionTarget(this.solutionPath(solutionId))
    const targetId = saved && this.deps.router.getProvider(saved)?.supported ? saved : SSIS_TARGET_AUTO_ID
    return this.deps.router.selectTarget(targetId)
  }

  async selectTarget(targetId: string, solutionId?: string): Promise<SsisExecutionTargetsSnapshot> {
    const path = solutionId && this.solutionPath(solutionId)
    const { router, recent } = this.deps
    if (!path || !recent || (targetId !== SSIS_TARGET_AUTO_ID && !router.getProvider(targetId))) {
      return router.selectTarget(targetId)
    }
    // Select synchronously in the router so an immediately following Run sees the new choice.
    const [selected] = await Promise.all([
      router.selectTarget(targetId),
      recent.setExecutionTarget(path, targetId === SSIS_TARGET_AUTO_ID ? undefined : targetId)
    ])
    return selected
  }

  async analyzePackage(input: SsisPortabilityAnalyzeInput): Promise<SsisPortabilityReport> {
    const target = this.deps.session.resolvePackageTarget(input.packageId)
    let projectPath: string | undefined
    if (target.projectId) {
      const proj = this.deps.session.resolveConnectionProject(target.projectId)
      if (!proj.isStandalone) {
        projectPath = proj.canonicalPath
      }
    }

    const requestedTargetId = input.targetId ?? this.deps.router.selectedTargetId
    const resolved = await this.deps.router.resolveCapabilities(requestedTargetId)

    const res = await this.deps.session.invokeBackend('ssisStudio.portability.analyze', {
      rootPath: target.canonicalRoot,
      packagePath: target.canonicalPath,
      ...(projectPath ? { projectPath } : {}),
      ...(target.solutionSessionId ? { solutionSessionId: target.solutionSessionId } : {}),
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      ...(resolved ? { targetCapabilities: resolved.capabilities } : {})
    }, input.requestId)

    return {
      packageId: target.packageId,
      packageName: res.packageName,
      protectionLevel: res.protectionLevel,
      overallTier: res.overallTier,
      summary: res.summary,
      findings: res.findings,
      nodeTiers: res.nodeTiers,
      truncated: res.truncated,
      elapsedMs: res.elapsedMs,
      selectedTargetId: requestedTargetId,
      resolvedTargetId: resolved?.provider.targetId ?? null,
      ...(resolved ? { resolvedTargetLabel: resolved.provider.label } : {}),
      ...(res.targetVerdict ? { targetVerdict: res.targetVerdict } : {}),
      analyzedAt: new Date().toISOString()
    }
  }

  async previewTierBMigration(input: SsisTierBMigrationPreviewInput): Promise<SsisTierBMigrationPreview> {
    if (!this.deps.scriptLang) {
      throw new Error('The C# Script Language Host is unavailable in this session.')
    }
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)
    const canonicalRoot = await canonicalizeWorkspaceRoot(ctx.canonicalRoot)
    const resolvedSourceDir = await resolveContainedPath(canonicalRoot, input.sourcePath)
    const manifest = await readManifestHint(canonicalRoot, resolvedSourceDir)
    const { files, hashes } = await collectScriptSourceFiles(canonicalRoot, resolvedSourceDir)

    if (files.length === 0) {
      throw new Error(`No editable script source files were found under '${input.sourcePath}'.`)
    }

    if (manifest.manifestHash) {
      hashes.set('__manifest__:varia.script.json', manifest.manifestHash)
    }

    const kind = input.kind ?? manifest.kind ?? 'scriptTask'
    const componentRole = input.componentRole ?? manifest.componentRole
    const readOnlyVariables = input.readOnlyVariables ?? manifest.readOnlyVariables
    const readWriteVariables = input.readWriteVariables ?? manifest.readWriteVariables

    const res = await this.deps.scriptLang.request('scriptLang.migrateTierB', {
      kind,
      ...(componentRole ? { componentRole } : {}),
      files,
      ...(readOnlyVariables ? { readOnlyVariables } : {}),
      ...(readWriteVariables ? { readWriteVariables } : {})
    })

    const previewToken = this.storePreviewSnapshot({
      projectId: input.projectId,
      canonicalRoot,
      sourcePath: input.sourcePath,
      canMigrate: res.canMigrate,
      fileHashes: hashes,
      createdAtMs: Date.now()
    })

    return {
      previewToken,
      projectId: input.projectId,
      ...(input.packageId ? { packageId: input.packageId } : {}),
      sourcePath: input.sourcePath,
      kind,
      ...(componentRole ? { componentRole } : {}),
      canMigrate: res.canMigrate,
      blockers: res.blockers,
      warnings: res.warnings,
      changes: res.changes,
      files: res.files
    }
  }

  async applyTierBMigration(input: SsisTierBMigrationApplyInput): Promise<SsisTierBMigrationApplyResult> {
    const ctx = this.deps.session.resolveConnectionProject(input.projectId)
    const canonicalRoot = await canonicalizeWorkspaceRoot(ctx.canonicalRoot)

    if (!this.deps.trust || !(await this.deps.trust.isTrusted(canonicalRoot))) {
      throw new SsisPortabilityUntrustedError()
    }

    this.pruneExpiredTokens()
    const snapshot = this.previewTokens.get(input.previewToken)
    if (
      !snapshot
      || snapshot.projectId !== input.projectId
      || snapshot.canonicalRoot !== canonicalRoot
      || snapshot.sourcePath !== input.sourcePath
    ) {
      throw new Error('Tier B migration preview has expired or does not match this script. Please re-open the migration preview.')
    }
    if (!snapshot.canMigrate) {
      throw new Error('Cannot apply Tier B migration while blocking Windows-only API errors remain.')
    }

    // Verify on-disk script files and manifest still match the exact previewed snapshot (zero silent overwrite of concurrent edits).
    const resolvedSourceDir = await resolveContainedPath(canonicalRoot, input.sourcePath)
    const currentManifest = await readManifestHint(canonicalRoot, resolvedSourceDir)
    const { hashes: currentHashes } = await collectScriptSourceFiles(canonicalRoot, resolvedSourceDir)
    if (currentManifest.manifestHash) {
      currentHashes.set('__manifest__:varia.script.json', currentManifest.manifestHash)
    }
    if (!mapsEqual(snapshot.fileHashes, currentHashes)) {
      this.previewTokens.delete(input.previewToken)
      throw new Error('Script files changed on disk after the migration preview was generated. Re-open the preview to review the latest diff before applying.')
    }

    const res = await this.deps.session.invokeBackend('ssisStudio.portability.applyTierBMigration', {
      rootPath: canonicalRoot,
      sourcePath: input.sourcePath,
      ...(input.updatedSourceFiles ? { updatedSourceFiles: input.updatedSourceFiles } : {}),
      ...(input.targetFramework ? { targetFramework: input.targetFramework } : {}),
      ...(ctx.solutionSessionId ? { solutionSessionId: ctx.solutionSessionId } : {})
    })
    this.previewTokens.delete(input.previewToken)
    await this.deps.session.refreshProjectSummary?.(input.projectId).catch(() => {})
    return res
  }

  private storePreviewSnapshot(record: PreviewSnapshotRecord): string {
    this.pruneExpiredTokens()
    while (this.previewTokens.size >= maxPreviewTokens) {
      const oldestKey = this.previewTokens.keys().next().value
      if (!oldestKey) break
      this.previewTokens.delete(oldestKey)
    }
    const token = randomBytes(16).toString('hex')
    this.previewTokens.set(token, record)
    return token
  }

  private pruneExpiredTokens(): void {
    const cutoff = Date.now() - previewTokenTtlMs
    for (const [key, entry] of this.previewTokens) {
      if (entry.createdAtMs < cutoff) this.previewTokens.delete(key)
    }
  }
}

/** Registers strict main-only portability & execution-target IPC channels (`trusted()` + strict zod). */
export function registerSsisStudioPortabilityIpc(deps: SsisStudioPortabilityIpcDeps): void {
  const { ipcMain, trusted, portability } = deps

  const register = <T>(channel: string, action: (arg: unknown) => Promise<T> | T, fallback: string): void => {
    ipcMain.handle(channel, async (event, arg): Promise<ApiResult<T>> => {
      if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender.' }
      try {
        return { ok: true, value: await action(arg) }
      } catch (error) {
        return asFailure(error, fallback)
      }
    })
  }

  register('varia:ssis-studio-list-execution-targets', arg => {
    const { forceRefresh } = ssisExecutionListTargetsSchema.parse(arg ?? {})
    return portability.listTargets(forceRefresh === true)
  }, 'Could not list SSIS execution targets.')

  register('varia:ssis-studio-select-execution-target', arg => {
    const input = ssisExecutionSelectTargetSchema.parse(arg)
    return 'restoreSolutionId' in input
      ? portability.restoreTarget(input.restoreSolutionId)
      : portability.selectTarget(input.targetId, input.solutionId)
  }, 'Could not select SSIS execution target.')

  register('varia:ssis-studio-portability-analyze', arg => {
    const input = ssisPortabilityAnalyzeSchema.parse(arg)
    return portability.analyzePackage(input)
  }, 'Could not analyze SSIS package portability.')

  register('varia:ssis-studio-portability-preview-tier-b', arg => {
    const input = ssisTierBMigrationPreviewSchema.parse(arg)
    return portability.previewTierBMigration(input)
  }, 'Could not generate Tier A -> Tier B migration preview.')

  register('varia:ssis-studio-portability-apply-tier-b', arg => {
    const input = ssisTierBMigrationApplySchema.parse(arg)
    return portability.applyTierBMigration(input)
  }, 'Could not apply Tier A -> Tier B script migration.')
}
