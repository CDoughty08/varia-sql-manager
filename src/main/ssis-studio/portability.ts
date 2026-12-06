import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import { scriptLangLimits, type ScriptLangFileInput } from '../../shared/ssis-lang-host/methods'
import {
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
import { canonicalizeWorkspaceRoot, resolveContainedPath } from '../ssis-workspace-registry'
import type { SsisExecutionRouter } from './execution-router'
import type { SsisStudioSessionService } from './session'

export interface SsisPortabilityServiceDeps {
  readonly session: Pick<
    SsisStudioSessionService,
    'resolvePackageTarget' | 'resolveConnectionProject' | 'invokeBackend'
  > & Partial<Pick<SsisStudioSessionService, 'refreshProjectSummary'>>
  readonly router: SsisExecutionRouter
  readonly scriptLang?: Pick<ScriptLangSupervisor, 'request'>
}

export interface SsisStudioPortabilityIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly portability: SsisPortabilityService
}

const skippedFolders = new Set(['.git', 'bin', 'obj', 'node_modules'])
const maxEnumerateDepth = 16

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

function isGeneratedScriptFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  return lower.endsWith('.g.cs') || lower === 'bufferwrapper.cs' || lower === 'componentwrapper.cs'
}

interface ScriptManifestHint {
  readonly kind?: 'scriptTask' | 'scriptComponent'
  readonly componentRole?: 'transform' | 'source' | 'destination'
  readonly readOnlyVariables?: readonly string[]
  readonly readWriteVariables?: readonly string[]
}

async function readManifestHint(dirPath: string): Promise<ScriptManifestHint> {
  try {
    const raw = await readFile(join(dirPath, 'varia.script.json'), 'utf8')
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
      ...(toStringList(parsed.readWriteVariables) ? { readWriteVariables: toStringList(parsed.readWriteVariables) } : {})
    }
  } catch {
    return {}
  }
}

async function collectScriptCSharpFiles(rootDir: string): Promise<ScriptLangFileInput[]> {
  const files: ScriptLangFileInput[] = []
  let totalChars = 0

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxEnumerateDepth || files.length >= scriptLangLimits.maxFilesPerSession) return
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= scriptLangLimits.maxFilesPerSession) break
      if (entry.isSymbolicLink()) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skippedFolders.has(entry.name.toLowerCase())) continue
        await walk(fullPath, depth + 1)
        continue
      }
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.cs') continue
      const rel = relative(rootDir, fullPath).replace(/\\/g, '/')
      if (!rel || rel.startsWith('..') || isGeneratedScriptFile(rel)) continue
      const info = await stat(fullPath)
      if (info.size > scriptLangLimits.maxFileChars * 4) continue
      const content = await readFile(fullPath, 'utf8')
      if (content.length > scriptLangLimits.maxFileChars) continue
      if (totalChars + content.length > scriptLangLimits.maxTotalChars) break
      totalChars += content.length
      files.push({ relativePath: rel, content })
    }
  }

  await walk(rootDir, 0)
  return files
}

/**
 * Main-process orchestrator for Phase 8A SSIS Portability Analyzer & Tier A -> Tier B migration:
 * - `analyzePackage`: 100% offline, zero-COM, safe in Restricted (Untrusted) Mode; supplies the
 *   selected execution target's live capabilities to `ssisStudio.portability.analyze`.
 * - `previewTierBMigration`: Reads externalized C# script files safely within workspace bounds and
 *   invokes `scriptLang.migrateTierB` on the isolated Roslyn sidecar to generate side-by-side diffs.
 * - `applyTierBMigration`: Calls `ssisStudio.portability.applyTierBMigration` only after explicit
 *   user confirmation of the diff preview, then refreshes the project summary.
 */
export class SsisPortabilityService {
  constructor(private readonly deps: SsisPortabilityServiceDeps) {}

  listTargets(forceRefresh = false): Promise<SsisExecutionTargetsSnapshot> {
    return this.deps.router.listTargets({ forceRefresh })
  }

  selectTarget(targetId: string): Promise<SsisExecutionTargetsSnapshot> {
    return this.deps.router.selectTarget(targetId)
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
    const manifest = await readManifestHint(resolvedSourceDir)
    const files = await collectScriptCSharpFiles(resolvedSourceDir)

    if (files.length === 0) {
      throw new Error(`No editable C# source files were found under '${input.sourcePath}'.`)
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

    return {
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
    const res = await this.deps.session.invokeBackend('ssisStudio.portability.applyTierBMigration', {
      rootPath: ctx.canonicalRoot,
      sourcePath: input.sourcePath,
      ...(input.updatedSourceFiles ? { updatedSourceFiles: input.updatedSourceFiles } : {}),
      ...(input.targetFramework ? { targetFramework: input.targetFramework } : {}),
      ...(ctx.solutionSessionId ? { solutionSessionId: ctx.solutionSessionId } : {})
    })
    await this.deps.session.refreshProjectSummary?.(input.projectId).catch(() => {})
    return res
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
    const forceRefresh = typeof arg === 'object' && arg !== null && (arg as { forceRefresh?: unknown }).forceRefresh === true
    return portability.listTargets(forceRefresh)
  }, 'Could not list SSIS execution targets.')

  register('varia:ssis-studio-select-execution-target', arg => {
    const { targetId } = ssisExecutionSelectTargetSchema.parse(arg)
    return portability.selectTarget(targetId)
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
