import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { ErrorCode } from '../../shared/ipc/wire/protocol'
import {
  scriptLangLimits,
  type ScriptLangFileInput,
  type ScriptLangSharedLibraryInput,
  type ScriptLangState
} from '../../shared/ssis-lang-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisScriptBuildTierASchema,
  ssisScriptBuildTierBSchema,
  ssisScriptCloseSchema,
  ssisScriptDiagnosticsSchema,
  ssisScriptOpenSchema,
  ssisScriptPositionSchema,
  ssisScriptSaveFileSchema,
  ssisScriptSetTierSchema,
  ssisScriptUpdateSchema,
  type SsisScriptBuildTierAInput,
  type SsisScriptBuildTierBInput,
  type SsisScriptCloseInput,
  type SsisScriptCompleteResult,
  type SsisScriptDefinitionResult,
  type SsisScriptDiagnosticsInput,
  type SsisScriptDiagnosticsResult,
  type SsisScriptEditorFile,
  type SsisScriptEditorSession,
  type SsisScriptHoverResult,
  type SsisScriptOpenInput,
  type SsisScriptPositionInput,
  type SsisScriptSaveFileInput,
  type SsisScriptSetTierInput,
  type SsisScriptSharedLibraryView,
  type SsisScriptTierABuildOutcome,
  type SsisScriptUpdateInput
} from '../../shared/ssis-studio/script-lang.ts'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  defaultTierBTargetFramework,
  type SsisProxyDeliveryMode,
  type SsisRuntimeDeploymentMode,
  type SsisScriptKind,
  type SsisScriptTier,
  type SsisStudioScriptMainMethods
} from '../../shared/ssis-studio/scripts.ts'
import type { ScriptLangSupervisor } from '../ssis-lang-host'
import { resolveContainedPath, SsisPathViolationError, type SsisWorkspaceRegistry } from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import type { ScriptBuildRunner } from './script-build-runner'

export interface SsisScriptBackendClient {
  request<M extends 'ssisStudio.scripts.stageTierA' | 'ssisStudio.scripts.finalizeTierA' | 'ssisStudio.scripts.stageTierB' | 'ssisStudio.scripts.finalizeTierB'>(
    method: M,
    params: SsisStudioScriptMainMethods[M]['params']
  ): Promise<SsisStudioScriptMainMethods[M]['result']>
}

export interface SsisScriptEditorHostDeps {
  readonly scriptLang: Pick<ScriptLangSupervisor, 'request' | 'state'>
  readonly registry: Pick<SsisWorkspaceRegistry, 'get'>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly buildRunner?: Pick<ScriptBuildRunner, 'runTierABuild'> & Partial<Pick<ScriptBuildRunner, 'runTierBBuild'>>
  readonly backend?: SsisScriptBackendClient
  readonly bundledSdkDir?: string
}

interface ParsedManifest {
  readonly kind?: SsisScriptKind
  readonly vstaProjectName?: string
  readonly tier?: SsisScriptTier
  readonly targetFramework?: string
  readonly proxyDeliveryMode?: SsisProxyDeliveryMode
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
  readonly batchSize?: number
  readonly targetServerVersion?: SsisTargetServerVersion
  readonly sharedLibraries?: readonly { readonly path: string; readonly targetFramework?: string }[]
}

interface TrackedSessionFile {
  readonly canonicalPath: string
  readonly readOnly: boolean
  readonly language: 'csharp' | 'json'
}

interface TrackedScriptSession {
  readonly sessionId: string
  readonly generation: number
  readonly projectId: string
  readonly canonicalRoot: string
  readonly sourcePath: string
  readonly scriptName: string
  readonly packageName: string
  readonly kind: SsisScriptKind
  readonly tier: SsisScriptTier
  readonly proxyDeliveryMode: SsisProxyDeliveryMode
  readonly runtimeDeployment: SsisRuntimeDeploymentMode
  readonly vstaProjectName: string
  readonly targetServerVersion: SsisTargetServerVersion
  readonly files: Map<string, TrackedSessionFile>
}

const maxEnumerateDepth = 16
const maxCSharpFileBytes = scriptLangLimits.maxFileChars * 4
const skippedFolders = new Set(['.git', 'bin', 'obj', 'node_modules'])

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !rel.includes(':') && !rel.startsWith('/') && !rel.startsWith('\\')
}

function isGeneratedReadOnlyFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  return lower.endsWith('.g.cs') || lower === 'bufferwrapper.cs' || lower === 'componentwrapper.cs'
}

function sanitizeIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z_]+/, '')
  return (cleaned || fallback).slice(0, 64)
}

function fileKey(projectId: string, relativePath: string): string {
  return `${projectId.toLowerCase()}::${relativePath.replace(/\\/g, '/').toLowerCase()}`
}

interface EnumeratedSourceFile {
  readonly relativePath: string
  readonly canonicalPath: string
  readonly size: number
}

async function enumerateCSharpFiles(
  canonicalRoot: string,
  baseDir: string,
  currentDir: string,
  depth: number,
  maxTotalFiles: number,
  out: EnumeratedSourceFile[]
): Promise<void> {
  if (depth > maxEnumerateDepth) {
    throw new SsisPathViolationError(`Directory depth exceeds maximum of ${maxEnumerateDepth}.`)
  }
  const entries = await readdir(currentDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    if (skippedFolders.has(entry.name.toLowerCase())) continue
    const candidateRel = relative(canonicalRoot, join(currentDir, entry.name))
    const resolved = await resolveContainedPath(canonicalRoot, candidateRel)
    if (!isStrictlyInside(baseDir, resolved)) {
      throw new SsisPathViolationError(`Path '${entry.name}' escapes its containing script or shared library directory.`)
    }
    const info = await stat(resolved)
    if (info.isDirectory()) {
      await enumerateCSharpFiles(canonicalRoot, baseDir, resolved, depth + 1, maxTotalFiles, out)
    } else if (info.isFile() && extname(entry.name).toLowerCase() === '.cs') {
      if (out.length >= maxTotalFiles) {
        throw new Error(`Script exceeds maximum of ${scriptLangLimits.maxFilesPerSession} source files.`)
      }
      if (info.size > maxCSharpFileBytes) {
        throw new Error(`File '${entry.name}' exceeds maximum size limit (${maxCSharpFileBytes} bytes).`)
      }
      const relFromBase = relative(baseDir, resolved).replace(/\\/g, '/')
      out.push({ relativePath: relFromBase, canonicalPath: resolved, size: info.size })
    }
  }
}

async function writeUtf8Atomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

/**
 * Main-process coordinator bridging opaque SSIS Studio script editor sessions to the lazy-spawned
 * `Varia.Ssis.ScriptLangHost` sidecar and Trust-gated `ScriptBuildRunner`.
 */
export class SsisScriptEditorHost {
  private readonly sessions = new Map<string, TrackedScriptSession>()

  constructor(private readonly deps: SsisScriptEditorHostDeps) {}

  getLangHostState(): ScriptLangState {
    return this.deps.scriptLang.state
  }

  async openScript(rawInput: SsisScriptOpenInput): Promise<SsisScriptEditorSession> {
    const input = ssisScriptOpenSchema.parse(rawInput)
    const handle = this.deps.registry.get(input.projectId)
    if (!handle) {
      throw new SsisPathViolationError('Selected SSIS project handle is no longer registered.')
    }

    const canonicalRoot = handle.canonicalRoot
    const projectDir = handle.kind === 'project' ? dirname(handle.canonicalPath) : canonicalRoot
    let resolvedInputPath = await resolveContainedPath(canonicalRoot, input.sourcePath)
    let inputStat = await stat(resolvedInputPath).catch(() => null)
    if (!inputStat && projectDir !== canonicalRoot) {
      const projectCandidate = await resolveContainedPath(projectDir, input.sourcePath)
      const containedInRoot = await resolveContainedPath(canonicalRoot, relative(canonicalRoot, projectCandidate))
      const projectStat = await stat(containedInRoot).catch(() => null)
      if (projectStat) {
        resolvedInputPath = containedInRoot
        inputStat = projectStat
      }
    }
    const scriptDir = inputStat?.isFile()
      ? await resolveContainedPath(canonicalRoot, relative(canonicalRoot, dirname(resolvedInputPath)))
      : resolvedInputPath
    const scriptDirStat = inputStat?.isFile() ? await stat(scriptDir).catch(() => null) : inputStat
    if (!scriptDirStat || !scriptDirStat.isDirectory()) {
      throw new SsisPathViolationError(`Externalized script folder '${input.sourcePath}' does not exist.`)
    }
    const normalizedSourcePath = relative(canonicalRoot, scriptDir).replace(/\\/g, '/')

    // Read optional varia.script.json manifest strictly inside scriptDir.
    let manifest: ParsedManifest = {}
    let manifestText: string | undefined
    const manifestRelFromRoot = relative(canonicalRoot, join(scriptDir, 'varia.script.json'))
    const manifestCanonical = await resolveContainedPath(canonicalRoot, manifestRelFromRoot).catch(() => null)
    if (manifestCanonical) {
      const mStat = await stat(manifestCanonical).catch(() => null)
      if (mStat?.isFile() && mStat.size <= 1024 * 1024) {
        manifestText = (await readFile(manifestCanonical, 'utf8')).replace(/\r\n/g, '\n')
        try {
          manifest = JSON.parse(manifestText) as ParsedManifest
        } catch {
          manifest = {}
        }
      }
    }

    const rawScriptName = input.scriptName || manifest.vstaProjectName || basename(scriptDir)
    const projectName = sanitizeIdentifier(rawScriptName, 'SsisScript')
    const kind: SsisScriptKind = input.kind ?? (manifest.kind === 'scriptComponent' ? 'scriptComponent' : 'scriptTask')
    const tier: SsisScriptTier = manifest.tier === 'tierB' ? 'tierB' : 'tierA'
    const proxyDeliveryMode: SsisProxyDeliveryMode = manifest.proxyDeliveryMode === 'verifiedCache' ? 'verifiedCache' : 'proxyPath'
    const runtimeDeployment: SsisRuntimeDeploymentMode = manifest.runtimeDeployment === 'selfContained' ? 'selfContained' : 'frameworkDependent'
    const targetFramework = tier === 'tierB' ? (manifest.targetFramework || defaultTierBTargetFramework) : defaultTierATargetFramework
    const batchSize = typeof manifest.batchSize === 'number' && manifest.batchSize >= 1 && manifest.batchSize <= 100_000
      ? Math.trunc(manifest.batchSize)
      : 10_000
    const targetServerVersion: SsisTargetServerVersion =
      manifest.targetServerVersion === 'SQLServer2019' || manifest.targetServerVersion === 'SQLServer2025'
        ? manifest.targetServerVersion
        : 'SQLServer2022'

    const primaryCsPaths: EnumeratedSourceFile[] = []
    await enumerateCSharpFiles(canonicalRoot, scriptDir, scriptDir, 0, scriptLangLimits.maxFilesPerSession, primaryCsPaths)
    if (primaryCsPaths.length === 0) {
      throw new Error(`No C# (.cs) source files were found in '${input.sourcePath}'.`)
    }

    const trackedFiles = new Map<string, TrackedSessionFile>()
    const editorFiles: SsisScriptEditorFile[] = []
    const langPrimaryFiles: ScriptLangFileInput[] = []
    let totalFiles = 0
    let totalChars = 0

    for (const entry of primaryCsPaths) {
      if (++totalFiles > scriptLangLimits.maxFilesPerSession) {
        throw new Error(`Script exceeds maximum of ${scriptLangLimits.maxFilesPerSession} source files.`)
      }
      const content = (await readFile(entry.canonicalPath, 'utf8')).replace(/\r\n/g, '\n')
      if (content.length > scriptLangLimits.maxFileChars) {
        throw new Error(`File '${entry.relativePath}' exceeds ${scriptLangLimits.maxFileChars} character limit.`)
      }
      totalChars += content.length
      if (totalChars > scriptLangLimits.maxTotalChars) {
        throw new Error('Script source exceeds total character limit.')
      }
      const readOnly = isGeneratedReadOnlyFile(entry.relativePath)
      langPrimaryFiles.push({ relativePath: entry.relativePath, content, readOnly })
      editorFiles.push({
        projectId: 'primary',
        projectName,
        isSharedLibrary: false,
        relativePath: entry.relativePath,
        displayPath: `${normalizedSourcePath}/${entry.relativePath}`,
        content,
        readOnly,
        language: 'csharp'
      })
      trackedFiles.set(fileKey('primary', entry.relativePath), {
        canonicalPath: entry.canonicalPath,
        readOnly,
        language: 'csharp'
      })
    }

    if (manifestText !== undefined && manifestCanonical) {
      editorFiles.push({
        projectId: 'primary',
        projectName,
        isSharedLibrary: false,
        relativePath: 'varia.script.json',
        displayPath: `${normalizedSourcePath}/varia.script.json`,
        content: manifestText,
        readOnly: true,
        language: 'json'
      })
      trackedFiles.set(fileKey('primary', 'varia.script.json'), {
        canonicalPath: manifestCanonical,
        readOnly: true,
        language: 'json'
      })
    }

    // Load referenced solution-local shared C# class libraries strictly within canonicalRoot.
    const langSharedLibs: ScriptLangSharedLibraryInput[] = []
    const sharedLibViews: SsisScriptSharedLibraryView[] = []
    const manifestLibs = Array.isArray(manifest.sharedLibraries) ? manifest.sharedLibraries.slice(0, scriptLangLimits.maxSharedLibraries) : []
    const usedLibIds = new Set<string>(['primary'])

    for (const lib of manifestLibs) {
      if (!lib || typeof lib.path !== 'string' || !lib.path.trim()) continue
      const resolvedTarget = await resolveContainedPath(canonicalRoot, lib.path)
      const targetStat = await stat(resolvedTarget).catch(() => null)
      if (!targetStat) continue
      const libDir = targetStat.isDirectory() ? resolvedTarget : dirname(resolvedTarget)
      // Never load the script directory itself, an ancestor containing it, or a subfolder inside it as a shared library.
      const relLibToScript = relative(libDir, scriptDir)
      const relScriptToLib = relative(scriptDir, libDir)
      const overlapsScriptDir =
        relLibToScript === ''
        || (!relLibToScript.startsWith('..') && !relLibToScript.includes(':'))
        || (!relScriptToLib.startsWith('..') && !relScriptToLib.includes(':'))
      if (overlapsScriptDir) continue
      const libNameRaw = targetStat.isDirectory() ? basename(libDir) : basename(resolvedTarget, extname(resolvedTarget))
      const libName = sanitizeIdentifier(libNameRaw, 'SharedLib')
      let libProjectId = `lib_${libName}`
      let suffix = 2
      while (usedLibIds.has(libProjectId.toLowerCase())) {
        libProjectId = `lib_${libName}_${suffix++}`
      }
      usedLibIds.add(libProjectId.toLowerCase())

      const libRelRoot = relative(canonicalRoot, libDir).replace(/\\/g, '/')
      const remainingFileBudget = Math.max(0, scriptLangLimits.maxFilesPerSession - totalFiles)
      const libCsPaths: EnumeratedSourceFile[] = []
      await enumerateCSharpFiles(canonicalRoot, libDir, libDir, 0, remainingFileBudget, libCsPaths)

      const libFiles: ScriptLangFileInput[] = []
      for (const entry of libCsPaths) {
        if (++totalFiles > scriptLangLimits.maxFilesPerSession) {
          throw new Error(`Script + shared libraries exceed maximum of ${scriptLangLimits.maxFilesPerSession} source files.`)
        }
        const content = (await readFile(entry.canonicalPath, 'utf8')).replace(/\r\n/g, '\n')
        if (content.length > scriptLangLimits.maxFileChars) {
          throw new Error(`Shared library file '${entry.relativePath}' exceeds ${scriptLangLimits.maxFileChars} character limit.`)
        }
        totalChars += content.length
        if (totalChars > scriptLangLimits.maxTotalChars) {
          throw new Error('Script + shared libraries exceed total character limit.')
        }
        libFiles.push({ relativePath: entry.relativePath, content, readOnly: false })
        editorFiles.push({
          projectId: libProjectId,
          projectName: libName,
          isSharedLibrary: true,
          relativePath: entry.relativePath,
          displayPath: `${libRelRoot}/${entry.relativePath}`,
          content,
          readOnly: false,
          language: 'csharp'
        })
        trackedFiles.set(fileKey(libProjectId, entry.relativePath), {
          canonicalPath: entry.canonicalPath,
          readOnly: false,
          language: 'csharp'
        })
      }

      if (libFiles.length > 0) {
        langSharedLibs.push({
          projectId: libProjectId,
          name: libName,
          rootRelativePath: libRelRoot,
          files: libFiles
        })
        sharedLibViews.push({
          projectId: libProjectId,
          name: libName,
          rootRelativePath: libRelRoot,
          fileCount: libFiles.length
        })
      }
    }

    let generation = 0
    const opened = await this.deps.scriptLang.request('scriptLang.openSession', {
      projectName,
      targetFramework,
      tier,
      targetServerVersion,
      files: langPrimaryFiles,
      ...(langSharedLibs.length > 0 ? { sharedLibraries: langSharedLibs } : {})
    }, {
      onSent: (_id, gen) => { generation = gen }
    })

    const trusted = await this.deps.trust.isTrusted(canonicalRoot)
    this.sessions.set(opened.sessionId, {
      sessionId: opened.sessionId,
      generation,
      projectId: input.projectId,
      canonicalRoot,
      sourcePath: normalizedSourcePath,
      scriptName: rawScriptName,
      packageName: input.packageName ?? '',
      kind,
      tier,
      proxyDeliveryMode,
      runtimeDeployment,
      vstaProjectName: manifest.vstaProjectName || projectName,
      targetServerVersion,
      files: trackedFiles
    })

    return {
      sessionId: opened.sessionId,
      projectId: input.projectId,
      packageName: input.packageName ?? '',
      scriptName: rawScriptName,
      kind,
      tier,
      proxyDeliveryMode,
      runtimeDeployment,
      targetFramework,
      batchSize,
      targetServerVersion,
      sourcePath: normalizedSourcePath,
      trusted,
      version: opened.version,
      files: editorFiles,
      sharedLibraries: sharedLibViews,
      referenceCount: opened.referenceCount,
      referenceNames: opened.referenceNames
    }
  }

  async updateDocument(rawInput: SsisScriptUpdateInput): Promise<{ sessionId: string; version: number; fileCount: number }> {
    const input = ssisScriptUpdateSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const tracked = session.files.get(fileKey(input.projectId, input.relativePath))
    if (!tracked) throw new SsisPathViolationError('Document is not registered in this script session.')
    if (tracked.readOnly) throw new Error(`File '${input.relativePath}' is read-only.`)
    if (tracked.language !== 'csharp') {
      return { sessionId: session.sessionId, version: 1, fileCount: session.files.size }
    }
    return this.deps.scriptLang.request('scriptLang.updateDocument', {
      sessionId: input.sessionId,
      projectId: input.projectId,
      relativePath: input.relativePath,
      content: input.content
    }, { generation: session.generation })
  }

  async saveFile(rawInput: SsisScriptSaveFileInput): Promise<{ saved: true; version: number }> {
    const input = ssisScriptSaveFileSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const tracked = session.files.get(fileKey(input.projectId, input.relativePath))
    if (!tracked) throw new SsisPathViolationError('Document is not registered in this script session.')
    if (tracked.readOnly) throw new Error(`Generated file '${input.relativePath}' is read-only and cannot be edited directly.`)

    // Re-verify canonical containment before writing to disk.
    const relFromRoot = relative(session.canonicalRoot, tracked.canonicalPath)
    const verifiedPath = await resolveContainedPath(session.canonicalRoot, relFromRoot)
    const normalizedContent = input.content.replace(/\r\n/g, '\n')

    // Validate & stage in ScriptLangHost BEFORE mutating disk so forbidden directives (#r/#load)
    // or size-limit rejections fail atomically without overwriting the file on disk.
    let version = 1
    if (tracked.language === 'csharp') {
      const updated = await this.deps.scriptLang.request('scriptLang.updateDocument', {
        sessionId: input.sessionId,
        projectId: input.projectId,
        relativePath: input.relativePath,
        content: normalizedContent
      }, { generation: session.generation })
      version = updated.version
    }

    try {
      await writeUtf8Atomic(verifiedPath, normalizedContent)
    } catch (writeError) {
      // Best-effort restore prior on-disk text in ScriptLangHost if disk write failed.
      if (tracked.language === 'csharp') {
        const prior = await readFile(verifiedPath, 'utf8').catch(() => null)
        if (prior !== null) {
          await this.deps.scriptLang.request('scriptLang.updateDocument', {
            sessionId: input.sessionId,
            projectId: input.projectId,
            relativePath: input.relativePath,
            content: prior.replace(/\r\n/g, '\n')
          }, { generation: session.generation }).catch(() => {})
        }
      }
      throw writeError
    }

    return { saved: true, version }
  }

  async diagnostics(rawInput: SsisScriptDiagnosticsInput): Promise<SsisScriptDiagnosticsResult> {
    const input = ssisScriptDiagnosticsSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    return this.deps.scriptLang.request('scriptLang.diagnostics', {
      sessionId: input.sessionId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.relativePath ? { relativePath: input.relativePath } : {})
    }, { generation: session.generation })
  }

  async complete(rawInput: SsisScriptPositionInput): Promise<SsisScriptCompleteResult> {
    const input = ssisScriptPositionSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    this.requireTrackedFile(session, input.projectId, input.relativePath)
    return this.deps.scriptLang.request('scriptLang.complete', {
      sessionId: input.sessionId,
      projectId: input.projectId,
      relativePath: input.relativePath,
      line: input.line,
      column: input.column,
      ...(input.triggerCharacter ? { triggerCharacter: input.triggerCharacter } : {})
    }, { generation: session.generation })
  }

  async hover(rawInput: SsisScriptPositionInput): Promise<SsisScriptHoverResult> {
    const input = ssisScriptPositionSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    this.requireTrackedFile(session, input.projectId, input.relativePath)
    return this.deps.scriptLang.request('scriptLang.hover', {
      sessionId: input.sessionId,
      projectId: input.projectId,
      relativePath: input.relativePath,
      line: input.line,
      column: input.column
    }, { generation: session.generation })
  }

  async definition(rawInput: SsisScriptPositionInput): Promise<SsisScriptDefinitionResult> {
    const input = ssisScriptPositionSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    this.requireTrackedFile(session, input.projectId, input.relativePath)
    return this.deps.scriptLang.request('scriptLang.definition', {
      sessionId: input.sessionId,
      projectId: input.projectId,
      relativePath: input.relativePath,
      line: input.line,
      column: input.column
    }, { generation: session.generation })
  }

  async closeSession(rawInput: SsisScriptCloseInput): Promise<{ sessionId: string; closed: boolean }> {
    const input = ssisScriptCloseSchema.parse(rawInput)
    const session = this.sessions.get(input.sessionId)
    this.sessions.delete(input.sessionId)
    if (!session) return { sessionId: input.sessionId, closed: false }
    try {
      return await this.deps.scriptLang.request('scriptLang.closeSession', { sessionId: input.sessionId }, { generation: session.generation })
    } catch {
      return { sessionId: input.sessionId, closed: false }
    }
  }

  async buildTierA(rawInput: SsisScriptBuildTierAInput): Promise<SsisScriptTierABuildOutcome> {
    const input = ssisScriptBuildTierASchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const buildId = input.buildId ?? randomUUID()
    const startedAt = Date.now()

    const trusted = await this.deps.trust.isTrusted(session.canonicalRoot)
    if (!trusted) {
      return {
        ok: false,
        buildId,
        code: 'WORKSPACE_UNTRUSTED',
        error: 'Cannot build SSIS scripts in Restricted (Untrusted) Mode. Trust this workspace folder first.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: []
      }
    }

    if (!this.deps.backend || !this.deps.buildRunner) {
      return {
        ok: false,
        buildId,
        code: 'BUILD_FAILED',
        error: 'Tier A script build services are not available in this session.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: []
      }
    }

    const stagingRoot = await mkdtemp(join(tmpdir(), 'varia-ssis-stage-'))
    try {
      const staged = await this.deps.backend.request('ssisStudio.scripts.stageTierA', {
        rootPath: session.canonicalRoot,
        stagingRoot,
        sourcePath: session.sourcePath,
        targetServerVersion: session.targetServerVersion
      })

      const buildResult = await this.deps.buildRunner.runTierABuild({
        buildId,
        workspaceRoot: session.canonicalRoot,
        stagingDir: staged.stagingDir,
        projectFilePath: staged.projectFilePath,
        nuGetConfigPath: staged.nuGetConfigPath,
        targetServerVersion: session.targetServerVersion
      })

      if (!buildResult.ok) {
        return {
          ok: false,
          buildId,
          code: buildResult.code ?? 'BUILD_FAILED',
          error: buildResult.error,
          durationMs: Date.now() - startedAt,
          stdout: buildResult.stdout,
          stderr: buildResult.stderr,
          outputTruncated: buildResult.outputTruncated,
          diagnostics: buildResult.diagnostics,
          warnings: [],
          missingReferences: staged.missingReferences
        }
      }

      const finalized = await this.deps.backend.request('ssisStudio.scripts.finalizeTierA', {
        rootPath: session.canonicalRoot,
        stagingRoot,
        outputDir: staged.outputDir,
        sourcePath: session.sourcePath,
        vstaProjectName: staged.vstaProjectName
      })

      return {
        ok: true,
        buildId,
        durationMs: Date.now() - startedAt,
        stdout: buildResult.stdout,
        stderr: buildResult.stderr,
        outputTruncated: buildResult.outputTruncated,
        diagnostics: buildResult.diagnostics,
        warnings: finalized.warnings,
        assemblyName: finalized.assemblyName,
        assemblyByteLength: finalized.assemblyByteLength,
        embeddedDependencies: finalized.embeddedDependencies,
        missingReferences: staged.missingReferences
      }
    } catch (error) {
      return {
        ok: false,
        buildId,
        code: 'STAGE_FAILED',
        error: error instanceof Error ? error.message : 'Tier A script staging or finalization failed.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: []
      }
    } finally {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Switches a script session between Tier A (`net472`) and Tier B (modern `.NET` Proxy) and/or updates
   * its enterprise delivery mode (`$Project::ProxyPath` vs. SHA-256 verified cache), persisting `varia.script.json`
   * atomically and reopening the Roslyn `AdhocWorkspace` session so `Varia.Ssis.ScriptSdk` references resolve live.
   */
  async setScriptTier(rawInput: SsisScriptSetTierInput): Promise<SsisScriptEditorSession> {
    const input = ssisScriptSetTierSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const scriptDir = await resolveContainedPath(session.canonicalRoot, session.sourcePath)
    const manifestRel = relative(session.canonicalRoot, join(scriptDir, 'varia.script.json'))
    const manifestPath = await resolveContainedPath(session.canonicalRoot, manifestRel)

    let rawManifest: Record<string, unknown> = {
      schemaVersion: 1,
      kind: session.kind,
      vstaProjectName: session.vstaProjectName,
      language: 'CSharp',
      targetServerVersion: session.targetServerVersion,
      entryPoint: 'Main'
    }
    const existingText = await readFile(manifestPath, 'utf8').catch(() => null)
    if (existingText) {
      try {
        const parsed = JSON.parse(existingText) as Record<string, unknown>
        if (parsed && typeof parsed === 'object') rawManifest = parsed
      } catch {
        // Re-seed clean manifest if unreadable.
      }
    }

    const nextDelivery: SsisProxyDeliveryMode = input.proxyDeliveryMode ?? session.proxyDeliveryMode
    const nextRuntimeDeployment: SsisRuntimeDeploymentMode = input.runtimeDeployment ?? session.runtimeDeployment
    rawManifest.tier = input.tier
    if (input.tier === 'tierB') {
      rawManifest.targetFramework = defaultTierBTargetFramework
      rawManifest.proxyDeliveryMode = nextDelivery
      rawManifest.runtimeDeployment = nextRuntimeDeployment
      rawManifest.proxyPathParameter = typeof rawManifest.proxyPathParameter === 'string' && rawManifest.proxyPathParameter
        ? rawManifest.proxyPathParameter
        : '$Project::ProxyPath'
      rawManifest.batchSize = typeof rawManifest.batchSize === 'number' ? rawManifest.batchSize : 10_000
    } else {
      rawManifest.targetFramework = defaultTierATargetFramework
      delete rawManifest.proxyDeliveryMode
      delete rawManifest.runtimeDeployment
    }

    await writeUtf8Atomic(manifestPath, JSON.stringify(rawManifest, null, 2) + '\n')
    await this.closeSession({ sessionId: session.sessionId })

    return this.openScript({
      projectId: session.projectId,
      sourcePath: session.sourcePath,
      scriptName: session.scriptName,
      packageName: session.packageName || undefined,
      kind: session.kind
    })
  }

  /**
   * Builds a Tier B (modern `.NET` Script Proxy) script strictly through Main's Workspace-Trust-gated
   * `ScriptBuildRunner` against the bundled offline `resources/ssis-sdk` feed.
   */
  async buildTierB(rawInput: SsisScriptBuildTierBInput): Promise<SsisScriptTierABuildOutcome> {
    const input = ssisScriptBuildTierBSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const buildId = input.buildId ?? randomUUID()
    const startedAt = Date.now()

    const trusted = await this.deps.trust.isTrusted(session.canonicalRoot)
    if (!trusted) {
      return {
        ok: false,
        buildId,
        code: 'WORKSPACE_UNTRUSTED',
        error: 'Cannot build Tier B SSIS scripts in Restricted (Untrusted) Mode. Trust this workspace folder first.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: [],
        tier: 'tierB'
      }
    }

    if (!this.deps.backend || !this.deps.buildRunner?.runTierBBuild || !this.deps.bundledSdkDir) {
      return {
        ok: false,
        buildId,
        code: 'BUILD_FAILED',
        error: 'Tier B script build services or bundled SDK directory are not available in this session.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: [],
        tier: 'tierB'
      }
    }

    const stagingRoot = await mkdtemp(join(tmpdir(), 'varia-ssis-stage-tierb-'))
    try {
      const deliveryMode = input.proxyDeliveryMode ?? session.proxyDeliveryMode
      const runtimeDeployment = input.runtimeDeployment ?? session.runtimeDeployment
      const staged = await this.deps.backend.request('ssisStudio.scripts.stageTierB', {
        rootPath: session.canonicalRoot,
        stagingRoot,
        sourcePath: session.sourcePath,
        bundledSdkDir: this.deps.bundledSdkDir,
        targetServerVersion: session.targetServerVersion,
        proxyDeliveryMode: deliveryMode,
        runtimeDeployment
      })

      const effectiveRuntimeDeployment: SsisRuntimeDeploymentMode = staged.runtimeDeployment ?? runtimeDeployment
      const buildShim = staged.missingReferences.length === 0
      const buildResult = await this.deps.buildRunner.runTierBBuild({
        buildId,
        workspaceRoot: session.canonicalRoot,
        stagingDir: staged.stagingDir,
        workerProjectFilePath: staged.workerProjectFilePath,
        shimProjectFilePath: staged.shimProjectFilePath,
        nuGetConfigPath: staged.nuGetConfigPath,
        buildShim,
        runtimeDeployment: effectiveRuntimeDeployment,
        targetServerVersion: session.targetServerVersion
      })

      if (!buildResult.ok) {
        return {
          ok: false,
          buildId,
          code: buildResult.code ?? 'BUILD_FAILED',
          error: buildResult.error,
          durationMs: Date.now() - startedAt,
          stdout: buildResult.stdout,
          stderr: buildResult.stderr,
          outputTruncated: buildResult.outputTruncated,
          diagnostics: buildResult.diagnostics,
          warnings: [],
          missingReferences: staged.missingReferences,
          tier: 'tierB',
          deliveryMode: staged.deliveryMode,
          runtimeDeployment: effectiveRuntimeDeployment
        }
      }

      const finalized = await this.deps.backend.request('ssisStudio.scripts.finalizeTierB', {
        stagingRoot,
        workerOutputDir: staged.workerOutputDir,
        vstaProjectName: staged.vstaProjectName,
        runtimeDeployment: effectiveRuntimeDeployment,
        ...(buildShim ? { shimOutputDir: staged.shimOutputDir } : {})
      })

      return {
        ok: true,
        buildId,
        durationMs: Date.now() - startedAt,
        stdout: buildResult.stdout,
        stderr: buildResult.stderr,
        outputTruncated: buildResult.outputTruncated,
        diagnostics: buildResult.diagnostics,
        warnings: finalized.warnings,
        assemblyName: finalized.workerAssemblyName,
        assemblyByteLength: finalized.workerAssemblyByteLength,
        missingReferences: staged.missingReferences,
        tier: 'tierB',
        workerSha256Hex: finalized.workerSha256Hex,
        deliveryMode: staged.deliveryMode,
        runtimeDeployment: effectiveRuntimeDeployment,
        shimCompiled: finalized.shimCompiled,
        companionFileCount: finalized.companionFileCount
      }
    } catch (error) {
      return {
        ok: false,
        buildId,
        code: 'STAGE_FAILED',
        error: error instanceof Error ? error.message : 'Tier B script staging or finalization failed.',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        diagnostics: [],
        warnings: [],
        tier: 'tierB'
      }
    } finally {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
    }
  }

  reset(): void {
    this.sessions.clear()
  }

  private requireSession(sessionId: string): TrackedScriptSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('Script editor session was not found or has been closed.')
    return session
  }

  private requireTrackedFile(session: TrackedScriptSession, projectId: string, relativePath: string): TrackedSessionFile {
    const tracked = session.files.get(fileKey(projectId, relativePath))
    if (!tracked) throw new SsisPathViolationError('Document is not registered in this script session.')
    return tracked
  }
}

export interface SsisScriptLangIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly host: SsisScriptEditorHost
}

function asFailure(error: unknown, fallback: string): ApiResult<never> {
  const message = error instanceof Error && error.message ? error.message : fallback
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: ErrorCode }).code
    : undefined
  return { ok: false, error: message, ...(code ? { code } : {}) }
}

/** Registers `varia:ssis-studio-script-*` IPC channels for the Monaco C# editor & lazy Roslyn language host. */
export function registerSsisScriptLangIpc(deps: SsisScriptLangIpcDeps): void {
  const { ipcMain, trusted, host } = deps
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

  register('varia:ssis-studio-script-lang-state', () => host.getLangHostState(), 'Could not read C# script language host state.')
  register('varia:ssis-studio-script-open', arg => host.openScript(arg as SsisScriptOpenInput), 'Could not open C# script editor session.')
  register('varia:ssis-studio-script-update', arg => host.updateDocument(arg as SsisScriptUpdateInput), 'Could not update script document.')
  register('varia:ssis-studio-script-save', arg => host.saveFile(arg as SsisScriptSaveFileInput), 'Could not save script file.')
  register('varia:ssis-studio-script-diagnostics', arg => host.diagnostics(arg as SsisScriptDiagnosticsInput), 'Could not fetch C# diagnostics.')
  register('varia:ssis-studio-script-complete', arg => host.complete(arg as SsisScriptPositionInput), 'Could not fetch C# completions.')
  register('varia:ssis-studio-script-hover', arg => host.hover(arg as SsisScriptPositionInput), 'Could not fetch C# hover info.')
  register('varia:ssis-studio-script-definition', arg => host.definition(arg as SsisScriptPositionInput), 'Could not resolve C# definition.')
  register('varia:ssis-studio-script-close', arg => host.closeSession(arg as SsisScriptCloseInput), 'Could not close C# script session.')
  register('varia:ssis-studio-script-build-tiera', arg => host.buildTierA(arg as SsisScriptBuildTierAInput), 'Could not build Tier A C# script.')
  register('varia:ssis-studio-script-build-tierb', arg => host.buildTierB(arg as SsisScriptBuildTierBInput), `Could not build Tier B (${defaultTierBDisplayName} Proxy) C# script.`)
  register('varia:ssis-studio-script-set-tier', arg => host.setScriptTier(arg as SsisScriptSetTierInput), 'Could not switch script execution tier.')
}
