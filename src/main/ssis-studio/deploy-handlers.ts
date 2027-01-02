import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, copyFile, mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import type { SsisTargetServerVersion, SsisWorkspaceSnapshot } from '../../shared/ssis-studio/contracts.ts'
import { methodAllows } from '../../shared/ipc/methods'
import type { ProviderId } from '../../shared/providers'
import {
  ssisBuildIspacSchema,
  ssisDeployProjectSchema,
  ssisDiffDeploySchema,
  ssisImportProjectSchema,
  ssisListCatalogSchema,
  type SsisBuildIspacInput,
  type SsisBuildIspacView,
  type SsisDeployProjectInput,
  type SsisDeployProjectView,
  type SsisDiffDeployInput,
  type SsisDiffDeployView,
  type SsisImportProjectInput,
  type SsisImportProjectView,
  type SsisListCatalogInput,
  type SsisPickedIspacFile,
  type SsisStudioCompiledScriptRef
} from '../../shared/ssis-studio/deploy.ts'
import type { SsisExecutionTargetKind } from '../../shared/ssis-studio/portability.ts'
import type { SsisPackageScriptView, SsisRuntimeDeploymentMode, SsisScriptBuildResult } from '../../shared/ssis-studio/scripts.ts'
import type { SsisDiagnosticItem } from '../../shared/ssis-studio/diagnostics'
import {
  canonicalizeWorkspaceRoot,
  displayLocationOf,
  isRootedSyntax,
  nativeRealpath,
  resolveContainedPath,
  SsisPathViolationError,
  validateRawPathSyntax,
  verifyNoUnsafeSymlinksBeforeRealpath,
  type SsisPathGuardDeps
} from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import { computeScriptBuildMemoKey, hashScriptSourceTree, tierAReferenceNote, type ScriptBuildRunner } from './script-build-runner'
import type { SsisStudioSessionService } from './session'
import { asFailure, ScriptBuildFailure } from './failure'

const MAX_ISPAC_PICK_BYTES = 256 * 1024 * 1024
const MAX_TRACKED_HANDLES = 128

interface RegisteredBuiltArtifact {
  readonly artifactId: string
  readonly projectId: string
  readonly canonicalRoot: string
  readonly ispacPath: string
  readonly configuration: string
  readonly protectionLevel: string
  readonly passwordDigest: string | null
  readonly tierBScripts: SsisBuildIspacView['tierBScripts']
  readonly warnings: readonly string[]
}

function digestBuildPassword(password: string | undefined): string | null {
  if (!password) return null
  return createHash('sha256').update(password, 'utf8').digest('hex')
}

interface RegisteredIspacFile {
  readonly fileId: string
  readonly canonicalPath: string
  readonly displayName: string
  readonly sizeBytes: number
}

export interface SsisStudioDeployIpcDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>
  readonly trusted: (event: IpcMainInvokeEvent) => boolean
  readonly getWindow: () => BrowserWindow | null
  readonly session: SsisStudioSessionService
  readonly trust?: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly buildRunner?: Pick<ScriptBuildRunner, 'runTierABuild'> & Partial<Pick<ScriptBuildRunner, 'runTierBBuild' | 'cancel'>>
  readonly bundledSdkDir?: string
  readonly providerOfConnection?: (connectionId: string) => ProviderId | undefined
  readonly pathGuardDeps?: SsisPathGuardDeps
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function scriptBuildError(
  result: SsisScriptBuildResult, script: SsisPackageScriptView, packageName: string,
  projectId: string, packageId: string, stagingDir: string, referenceNote?: string
): Error {
  const code = result.code ?? 'BUILD_FAILED'
  const label = script.tier === 'tierB' ? `${script.isLinked ? 'linked' : 'local'} Tier B script` : 'script'
  const title = `Failed to build ${label} '${script.displayName}' for package '${packageName}'`
  if (code === 'BUILD_FAILED' && result.diagnostics?.some(item => item.severity === 'error')) {
    // Only carry parsed diagnostics across IPC. Never send the whole restore/build log or
    // use a compiler-supplied path to open a file outside this script's existing editor session.
    const diagnostics: SsisDiagnosticItem[] = result.diagnostics.map(item => {
      const path = item.file?.replace(/\\/g, '/').replace(/^\.\//, '')
      const staged = path && isRootedSyntax(path) ? relativeDisplay(stagingDir, path) : path
      // Strip the stager's source folder exactly once. User folders may also be named "src".
      const file = staged?.replace(/^(?:(?:worker|shim|shared\/[^/]+)\/)?src\//i, '')
      const location = file && item.line ? `${file}(${item.line},${item.column ?? 1})` : file
      return {
        source: 'build', surface: 'scripts', severity: item.severity, code: item.code ?? 'MSBUILD',
        objectName: `${packageName} · ${script.displayName}`,
        message: [location, item.message].filter(Boolean).join(' · '),
        ...(file && item.line ? { scriptLocation: {
          script: { projectId, packageId, sourcePath: script.sourcePath, scriptName: script.displayName,
            targetId: script.targetId, kind: script.kind, packageName },
          file, line: item.line, column: item.column ?? 1
        } } : {})
      }
    })
    const first = diagnostics.find(item => item.severity === 'error')!
    return new ScriptBuildFailure(code, `${title}: ${first.code} ${first.message}`, diagnostics)
  }
  return makeCodedError(code, [`${title}:`, referenceNote, result.error ?? 'build failed'].filter(Boolean).join(' '))
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function relativeDisplay(root: string, target: string): string {
  const rel = relative(root, target).replace(/\\/g, '/')
  return rel && rel !== '..' && !rel.startsWith('../') ? rel : basename(target)
}

/**
 * Main-process coordinator for PR 5A:
 * - Translates opaque renderer `projectId`, `artifactId`, `ispacFileId`, and `locationId` handles into
 *   canonical paths (renderer never sends or receives raw filesystem paths).
 * - Enforces Workspace Trust in Main BEFORE calling `Varia.Backend` for build/export/deploy.
 * - Enforces `Providers.cs` / `methodAllows` SQL-Server-only parity for every `connectionId`.
 * - Wires every long-running RPC through `session.invokeBackend(..., requestId)` so `varia:ssis-studio-cancel`
 *   cancels active builds, diffs, deployments, and imports cleanly.
 */
interface MemoizedScriptBuildArtifact {
  readonly projectId: string
  readonly canonicalRoot: string
  readonly memoKey: string
  readonly tier: 'TierA' | 'TierB'
  readonly assemblyPath: string
  readonly assemblyDigest: string
  readonly workerDigest?: string
  readonly assemblyName: string
  readonly tierBWorkerPath?: string
  readonly tierBWorkerFileName?: string
  readonly tierBDeliveryMode?: string
}

const MAX_MEMOIZED_SCRIPT_BUILDS = 64

async function artifactDigest(root: string, path: string): Promise<string> {
  const file = await resolveContainedPath(root, path)
  const info = await stat(file)
  if (!info.isFile() || !info.size || info.size > 128 * 1024 * 1024) {
    throw makeCodedError('BUILD_FAILED', 'The compiled script is empty or exceeds the script size limit.')
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { end: info.size - 1 })) hash.update(chunk)
  return hash.digest('hex')
}

async function isCurrentArtifact(record: MemoizedScriptBuildArtifact): Promise<boolean> {
  try {
    return await artifactDigest(record.canonicalRoot, record.assemblyPath) === record.assemblyDigest
      && (!record.tierBWorkerPath || await artifactDigest(record.canonicalRoot, record.tierBWorkerPath) === record.workerDigest)
  } catch {
    return false
  }
}

export class SsisDeployCoordinator {
  private readonly artifacts = new Map<string, RegisteredBuiltArtifact>()
  private readonly pickedFiles = new Map<string, RegisteredIspacFile>()
  private activeScriptBuilds = 0
  private readonly scriptBuildCache = new Map<string, MemoizedScriptBuildArtifact>()

  constructor(
    private readonly deps: Pick<SsisStudioDeployIpcDeps, 'session' | 'trust' | 'buildRunner' | 'bundledSdkDir' | 'providerOfConnection' | 'pathGuardDeps'>
  ) {}

  clear(): void {
    this.artifacts.clear()
    this.pickedFiles.clear()
    this.scriptBuildCache.clear()
  }

  /** Clears built .ispac artifacts and memoized script builds strictly for the specified projects. */
  clearForProjects(projectIds: Iterable<string>): void {
    const targetIds = new Set(projectIds)
    if (targetIds.size === 0) return
    for (const [artifactId, artifact] of [...this.artifacts.entries()]) {
      if (targetIds.has(artifact.projectId)) {
        this.artifacts.delete(artifactId)
      }
    }
    for (const [cacheKey, entry] of [...this.scriptBuildCache.entries()]) {
      if (targetIds.has(entry.projectId)) {
        this.scriptBuildCache.delete(cacheKey)
      }
    }
  }

  async registerPickedIspacFile(rawPath: string): Promise<SsisPickedIspacFile> {
    const pathDeps = this.deps.pathGuardDeps ?? {}
    const platform = pathDeps.platform ?? process.platform
    const rp = pathDeps.realpath ?? nativeRealpath
    const st = pathDeps.stat ?? (p => stat(p))

    validateRawPathSyntax(rawPath, true, platform)
    if (!isRootedSyntax(rawPath, platform) && !isAbsolute(rawPath)) {
      throw new SsisPathViolationError('Selected .ispac path must be an absolute local file path.')
    }
    if (extname(rawPath).toLowerCase() !== '.ispac') {
      throw new SsisPathViolationError('Selected file must have a .ispac extension.')
    }
    await verifyNoUnsafeSymlinksBeforeRealpath(rawPath, pathDeps)

    const canonicalPath = await rp(rawPath)
    validateRawPathSyntax(canonicalPath, true, platform)
    if (canonicalPath.startsWith('\\\\') || canonicalPath.startsWith('//')) {
      throw new SsisPathViolationError('Network/UNC .ispac paths are prohibited.')
    }
    if (extname(canonicalPath).toLowerCase() !== '.ispac') {
      throw new SsisPathViolationError('Resolved .ispac target must have a .ispac extension.')
    }
    const info = await st(canonicalPath)
    if (!info.isFile()) {
      throw new SsisPathViolationError('Selected .ispac path is not a regular file.')
    }
    const sizeBytes = 'size' in info && typeof (info as { size?: unknown }).size === 'number'
      ? (info as { size: number }).size
      : 0
    if (sizeBytes > MAX_ISPAC_PICK_BYTES) {
      throw makeCodedError('SSIS_ARCHIVE_TOO_LARGE', 'Selected .ispac archive exceeds the 256 MiB maximum limit.')
    }

    const fileId = randomUUID()
    const record: RegisteredIspacFile = {
      fileId,
      canonicalPath,
      displayName: basename(canonicalPath),
      sizeBytes
    }
    this.rememberEntry(this.pickedFiles, fileId, record)
    return {
      fileId: record.fileId,
      displayName: record.displayName,
      sizeBytes: record.sizeBytes
    }
  }

  async buildIspac(input: SsisBuildIspacInput): Promise<SsisBuildIspacView> {
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'Building an .ispac requires an open .dtproj project.')
    }

    const isTrusted = this.deps.trust ? await this.deps.trust.isTrusted(project.canonicalRoot) : false
    if (!isTrusted) {
      throw makeCodedError(
        'SSIS_UNTRUSTED_WORKSPACE',
        'Building an .ispac or Package Deployment bundle is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.'
      )
    }

    using batch = await this.compileProjectScripts(project, input.requestId)
    const compiledScripts = batch.scripts
    const res = await this.deps.session.invokeBackend('ssisStudio.buildIspac', {
      rootPath: project.canonicalRoot,
      projectPath: project.canonicalPath,
      trusted: true,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.configuration ? { configuration: input.configuration } : {}),
      ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
      ...(input.msdbFolderPath ? { msdbFolderPath: input.msdbFolderPath } : {}),
      ...(input.cleanGitStripDesignTime !== undefined ? { cleanGitStripDesignTime: input.cleanGitStripDesignTime } : {}),
      ...(compiledScripts.length > 0 ? { compiledScripts } : {}),
      solutionSessionId: project.solutionSessionId,
      projectKey: project.projectKey
    }, input.requestId)

    const effectiveConfiguration = input.configuration?.trim() || 'Development'
    let artifactId: string | undefined
    if (res.ispacPath) {
      artifactId = randomUUID()
      this.rememberEntry(this.artifacts, artifactId, {
        artifactId,
        projectId: input.projectId,
        canonicalRoot: project.canonicalRoot,
        ispacPath: res.ispacPath,
        configuration: effectiveConfiguration,
        protectionLevel: res.protectionLevel,
        passwordDigest: digestBuildPassword(input.password),
        tierBScripts: res.tierBScripts,
        warnings: res.warnings
      })
    }

    return {
      mode: res.mode,
      projectId: input.projectId,
      projectName: res.projectName,
      ...(artifactId ? { artifactId } : {}),
      displayOutput: res.ispacPath
        ? relativeDisplay(project.canonicalRoot, res.ispacPath)
        : relativeDisplay(project.canonicalRoot, res.exportDirectory ?? res.stagedBinDirectory),
      ...(res.dtsConfigPath ? { displayDtsConfig: relativeDisplay(project.canonicalRoot, res.dtsConfigPath) } : {}),
      ...(res.msdbManifestPath ? { displayMsdbManifest: relativeDisplay(project.canonicalRoot, res.msdbManifestPath) } : {}),
      sizeBytes: res.sizeBytes,
      ...(res.sha256Hex ? { sha256Hex: res.sha256Hex } : {}),
      protectionLevel: res.protectionLevel,
      targetServerVersion: res.targetServerVersion,
      packageNames: res.packageNames,
      connectionManagerNames: res.connectionManagerNames,
      projectParameterCount: res.projectParameterCount,
      injectedScriptCount: res.injectedScriptCount,
      tierBScripts: res.tierBScripts,
      hasProxyPathParameter: res.hasProxyPathParameter,
      warnings: res.warnings
    }
  }

  private async executionProject(target: ReturnType<SsisStudioSessionService['resolvePackageTarget']>) {
    // Standalone packages use their own handle as the project id.
    const project = this.deps.session.resolveConnectionProject(target.projectId ?? target.packageId)
    if (project.canonicalRoot !== target.canonicalRoot || project.solutionSessionId !== target.solutionSessionId
      || !await this.deps.trust?.isTrusted(project.canonicalRoot)) {
      throw makeCodedError('SSIS_UNTRUSTED_WORKSPACE', 'Trust this workspace folder before building scripts.')
    }
    return project
  }

  /** Ask to save only open editors whose source or shared library the selected run will build. */
  async executionScriptSources(packageId: string): Promise<string[]> {
    const project = await this.executionProject(this.deps.session.resolvePackageTarget(packageId))
    const root = await canonicalizeWorkspaceRoot(project.canonicalRoot)
    const sources = new Set<string>()
    for await (const { inspected } of this.inspectPackages(project, root, packageId, 'localWindows')) {
      for (const script of inspected.scripts) {
        if (!script.externalized && !script.isLinked) continue
        for (const path of [script.sourcePath, ...script.sharedLibraries]) {
          const resolved = await resolveContainedPath(root, path)
          const dir = (await stat(resolved)).isDirectory() ? resolved : dirname(resolved)
          sources.add(relative(root, dir).replace(/\\/g, '/'))
        }
      }
    }
    return [...sources]
  }

  async compileForExecution(
    target: ReturnType<SsisStudioSessionService['resolvePackageTarget']>,
    kind: SsisExecutionTargetKind,
    requestId?: string
  ) {
    const project = await this.executionProject(target)
    const batch = await this.compileProjectScripts(project, requestId, kind, target.packageId)
    try {
      if (requestId && this.deps.session.isRequestCancelled?.(requestId)) {
        throw makeCodedError('BUILD_CANCELLED', 'SSIS script build was canceled.')
      }
      const current = this.deps.session.resolvePackageTarget(target.packageId)
      if (current.solutionSessionId !== target.solutionSessionId || current.canonicalPath !== target.canonicalPath
        || current.projectId !== target.projectId || !await this.deps.trust?.isTrusted(project.canonicalRoot)) {
        throw makeCodedError('BUILD_CANCELLED', 'The package or workspace trust changed while building scripts.')
      }
      if (kind !== 'localCrossPlatform' && batch.scripts.some(s => s.tier === 'TierB' && s.assemblyPath === s.tierBWorkerPath)) {
        throw makeCodedError('BUILD_FAILED', 'The Tier B script requires a Windows SSIS proxy. Install the matching SSIS references and rebuild the script.')
      }
      return batch
    } catch (error) {
      batch[Symbol.dispose]()
      throw error
    }
  }

  private async compileProjectScripts(
    project: ReturnType<SsisStudioSessionService['resolveConnectionProject']>,
    requestId?: string,
    kind?: SsisExecutionTargetKind,
    packageId?: string
  ) {
    const hold = this.holdScriptCache()
    let stagingDir: string | undefined
    try {
      const built = await this.buildExternalizedProjectScripts(
        project, `.varia/build-staging/${randomUUID()}`, dir => { stagingDir = dir }, requestId, kind, packageId
      )
      return { ...built, ...hold }
    } catch (error) {
      hold[Symbol.dispose]()
      throw error
    } finally {
      // Only cached paths leave the builder. The staging directory is private to this request.
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Deployment starts with the whole project. Run and Validate expand saved Execute Package
   * references from the selected package, inspecting each package at most once per traversal. */
  private async *inspectPackages(
    project: ReturnType<SsisStudioSessionService['resolveConnectionProject']>,
    canonicalRoot: string, packageId?: string, kind?: SsisExecutionTargetKind, requestId?: string
  ) {
    const projectDir = await canonicalizeWorkspaceRoot(dirname(project.canonicalPath))
    const pending = project.packages.filter(pkg => !packageId || pkg.id === packageId)
    if (packageId && !pending.length) throw makeCodedError('BUILD_CANCELLED', 'The selected package is no longer in this project.')
    const remaining = new Map(project.packages.filter(pkg => packageId && pkg.id !== packageId)
      .map(pkg => [basename(pkg.relativePath.replace(/\\/g, '/')).toLowerCase(), pkg]))
    for (const pkg of pending) {
      if (requestId && this.deps.session.isRequestCancelled?.(requestId)) {
        throw makeCodedError('BUILD_CANCELLED', 'SSIS script build was canceled.')
      }
      const pkgRelFromRoot = relative(canonicalRoot, project.isStandalone ? project.canonicalPath : join(projectDir, pkg.relativePath)).replace(/\\/g, '/')
      const resolvedPkgPath = await resolveContainedPath(canonicalRoot, pkgRelFromRoot)

      const packageContext = {
        packagePath: resolvedPkgPath,
        solutionSessionId: project.solutionSessionId,
        projectKey: project.projectKey,
        ...(kind === 'localWindows' ? { allowUserKeyForLocalHost: true } : {})
      }
      const inspect = () => this.deps.session.invokeBackend('ssisStudio.scripts.inspect', {
        rootPath: canonicalRoot, ...packageContext
      }, requestId)
      const inspected = await inspect()
      if (inspected.projectCalls == null) {
        pending.push(...remaining.values())
        remaining.clear()
      } else {
        for (const name of inspected.projectCalls) {
          const key = name.toLowerCase()
          const child = remaining.get(key)
          if (child) {
            pending.push(child)
            remaining.delete(key)
          }
        }
      }
      yield { pkg, packageContext, inspect, inspected }
    }
  }

  /**
   * Builds externalized and linked shared scripts referenced by the selected packages inside a
   * workspace-contained `.varia/build-staging/<buildId>/` directory (cleaned in `finally`) and memoizes
   * compiled outputs into `.varia/script-cache/<memoHash>/` strictly keyed on
   * `(sourcePath, sourceContentHash, sharedLibsContentHash, vstaProjectName, bindingHash, targetServerVersion, tier, runtimeDeployment)`.
   */
  private async buildExternalizedProjectScripts(
    project: ReturnType<SsisStudioSessionService['resolveConnectionProject']>,
    stagingBaseRel: string,
    onStagingRootCreated?: (dir: string) => void,
    requestId?: string,
    kind?: SsisExecutionTargetKind,
    packageId?: string
  ): Promise<{ scripts: SsisStudioCompiledScriptRef[]; targetServerVersion?: SsisTargetServerVersion }> {
    const buildRunner = this.deps.buildRunner
    if (!buildRunner || !project.packages.length) return { scripts: [] }

    const canonicalRoot = await canonicalizeWorkspaceRoot(project.canonicalRoot)
    let version = project.targetServerVersion
    const compiledScripts: SsisStudioCompiledScriptRef[] = []
    const verifyInputs: (() => Promise<void>)[] = []
    const completed = new Map<string, MemoizedScriptBuildArtifact>()
    const changed = () => makeCodedError('BUILD_FAILED', 'Script inputs changed during the build. Review the saved files and try again.')
    let stagingRoot: string | null = null

    const ensureStagingRoot = async (): Promise<string> => {
      if (stagingRoot) return stagingRoot
      const resolved = await resolveContainedPath(canonicalRoot, stagingBaseRel)
      onStagingRootCreated?.(resolved)
      await mkdir(resolved, { recursive: true })
      stagingRoot = resolved
      return resolved
    }

    for await (const { pkg, packageContext, inspect, inspected } of this.inspectPackages(project, canonicalRoot, packageId, kind, requestId)) {
      if (inspected.scripts.some(s => s.externalized || s.isLinked)) {
        // A later script's manifest can change while compiling an earlier script. Check
        // all staging inputs, including delivery mode, independently of the source hashes.
        const inputs = JSON.stringify(inspected.scripts)
        verifyInputs.push(async () => {
          const current = await inspect()
          if (current.fileSha256 !== inspected.fileSha256 || JSON.stringify(current.scripts) !== inputs) throw changed()
        })
      }

      const pkgFileName = basename(packageContext.packagePath)
      // A linked script may omit the version. Resolve the whole standalone package first.
      const scripts = inspected.scripts.filter(s => s.externalized || s.isLinked)
      if (project.isStandalone) {
        for (const script of scripts) {
          if (!script.targetServerVersion) continue
          if (version && version !== script.targetServerVersion) {
            throw makeCodedError('BUILD_FAILED', 'The scripts in this standalone package target different versions of SSIS. Choose one version before running.')
          }
          version = script.targetServerVersion
        }
      }
      const targetServerVersion = version ?? 'SQLServer2022'
      for (const script of scripts) {
        const tier = script.tier === 'tierB' ? 'tierB' : 'tierA'
        const allowInstalledFallback = kind === 'localWindows'
        const runtimeDeployment: SsisRuntimeDeploymentMode = script.runtimeDeployment === 'selfContained'
          ? 'selfContained'
          : 'frameworkDependent'
        const hybridWorker = tier === 'tierB' && kind === 'hybridSplit'
        if (hybridWorker && runtimeDeployment === 'selfContained') {
          throw makeCodedError('BUILD_FAILED', 'Hybrid Split requires a framework-dependent Tier B worker. Change the script deployment mode or run the package on Windows.')
        }
        const { sourceContentHash, sharedLibsContentHash } = await hashScriptSourceTree(
          canonicalRoot,
          script.sourcePath,
          script.isLinked === true
        )
        verifyInputs.push(async () => {
          const current = await hashScriptSourceTree(canonicalRoot, script.sourcePath, script.isLinked === true)
          if (sourceContentHash !== current.sourceContentHash || sharedLibsContentHash !== current.sharedLibsContentHash) throw changed()
        })
        const memoKey = computeScriptBuildMemoKey({
          sourcePath: script.sourcePath,
          sourceContentHash,
          sharedLibsContentHash,
          vstaProjectName: script.vstaProjectName,
          // Staged variable and pipeline wrappers depend on package metadata as well as the sidecar.
          bindingHash: JSON.stringify([script.bindingHash, inspected.fileSha256]),
          // The shared hybrid snapshot needs exact SSIS references and a bundled worker.
          targetServerVersion: allowInstalledFallback ? `${targetServerVersion}/localWindows`
            : hybridWorker ? `${targetServerVersion}/hybridSplit`
            : tier === 'tierB' && kind === 'localCrossPlatform' ? `${targetServerVersion}/localDotNet` : targetServerVersion,
          tier,
          runtimeDeployment
        })

        // Fast path: reuse memoized workspace-contained artifact strictly scoped to (canonicalRoot, memoKey).
        const cacheKey = `${canonicalRoot}\0${memoKey}`
        const cached = completed.get(cacheKey) ?? this.scriptBuildCache.get(cacheKey)
        if (cached
          && cached.canonicalRoot === canonicalRoot
          && !(kind !== 'localCrossPlatform' && cached.tier === 'TierB' && cached.assemblyPath === cached.tierBWorkerPath)
          && await isCurrentArtifact(cached)) {
          // Bump LRU order on hit.
          completed.set(cacheKey, cached)
          compiledScripts.push({
            packageName: pkgFileName,
            targetId: script.targetId,
            tier: cached.tier,
            assemblyPath: cached.assemblyPath,
            assemblySha256: cached.assemblyDigest,
            ...(cached.workerDigest ? { tierBWorkerSha256: cached.workerDigest } : {}),
            assemblyName: cached.assemblyName,
            ...(cached.tierBWorkerPath ? { tierBWorkerPath: cached.tierBWorkerPath } : {}),
            ...(cached.tierBWorkerFileName ? { tierBWorkerFileName: cached.tierBWorkerFileName } : {}),
            ...(cached.tierBDeliveryMode ? { tierBDeliveryMode: cached.tierBDeliveryMode } : {})
          })
          continue
        }

        if (requestId && this.deps.session.isRequestCancelled?.(requestId)) {
          throw makeCodedError('BUILD_CANCELLED', 'SSIS script build was canceled.')
        }

        const activeStagingRoot = await ensureStagingRoot()
        const cacheDir = await resolveContainedPath(canonicalRoot, `.varia/script-cache/${memoKey}`)
        await mkdir(cacheDir, { recursive: true })

        if (tier === 'tierB' && kind && (!buildRunner.runTierBBuild || !this.deps.bundledSdkDir)) {
          throw makeCodedError('BUILD_FAILED', 'The Tier B script build tools are unavailable.')
        }
        if (tier === 'tierB' && buildRunner.runTierBBuild && this.deps.bundledSdkDir) {
          const staged = await this.deps.session.invokeBackend('ssisStudio.scripts.stageTierB', {
            rootPath: canonicalRoot,
            stagingRoot: activeStagingRoot,
            sourcePath: script.sourcePath,
            bundledSdkDir: this.deps.bundledSdkDir,
            targetServerVersion,
            ...(allowInstalledFallback ? { allowInstalledFallback } : {}),
            ...(allowInstalledFallback || hybridWorker ? { bundleWorker: true } : {}),
            ...packageContext,
            targetId: script.targetId,
            vstaProjectNameOverride: script.vstaProjectName,
            targetServerVersionOverride: targetServerVersion,
            ...(script.proxyDeliveryMode ? { proxyDeliveryMode: script.proxyDeliveryMode } : {}),
            runtimeDeployment
          }, requestId)

          const effectiveRuntime: SsisRuntimeDeploymentMode = staged.runtimeDeployment ?? runtimeDeployment
          if (hybridWorker && effectiveRuntime !== runtimeDeployment) throw changed()
          if (hybridWorker && staged.missingReferences.length > 0) {
            throw makeCodedError('BUILD_FAILED', 'Hybrid Split requires a Windows SSIS proxy. Install the matching SSIS references and rebuild the script.')
          }
          const buildShim = kind !== 'localCrossPlatform' && staged.missingReferences.length === 0
          const scriptBuildId = randomUUID()
          if (requestId && this.deps.session.isRequestCancelled?.(requestId)) {
            throw makeCodedError('BUILD_CANCELLED', 'SSIS script build was canceled.')
          }
          const unregisterCancel = requestId
            ? this.deps.session.registerCancelHook?.(requestId, () => { void buildRunner.cancel?.(scriptBuildId) })
            : undefined
          let buildResult
          try {
            buildResult = await buildRunner.runTierBBuild({
              buildId: scriptBuildId,
              projectId: project.projectId,
              workspaceRoot: canonicalRoot,
              stagingDir: staged.stagingDir,
              workerProjectFilePath: staged.workerProjectFilePath,
              shimProjectFilePath: staged.shimProjectFilePath,
              nuGetConfigPath: staged.nuGetConfigPath,
              buildShim,
              runtimeDeployment: effectiveRuntime,
              targetServerVersion
            })
          } finally {
            unregisterCancel?.()
          }
          if (!buildResult.ok) {
            throw scriptBuildError(buildResult, script, pkgFileName, project.projectId, pkg.id, staged.stagingDir)
          }

          const finalized = await this.deps.session.invokeBackend('ssisStudio.scripts.finalizeTierB', {
            stagingRoot: activeStagingRoot,
            workerOutputDir: staged.workerOutputDir,
            vstaProjectName: staged.vstaProjectName,
            runtimeDeployment: effectiveRuntime,
            ...(buildShim ? { shimOutputDir: staged.shimOutputDir } : {})
          }, requestId)

          const safeAsm = staged.vstaProjectName
          const workerFileName = `${finalized.workerAssemblyName}${effectiveRuntime === 'selfContained' ? '.exe' : '.dll'}`
          const canonicalWorkerOutDir = await resolveContainedPath(activeStagingRoot, staged.workerOutputDir, {}, { allowRoot: true })
          const stagedWorkerPath = await resolveContainedPath(canonicalWorkerOutDir, workerFileName)
          const cachedWorkerPath = await resolveContainedPath(canonicalRoot, `.varia/script-cache/${memoKey}/${workerFileName}`)
          await copyFile(stagedWorkerPath, cachedWorkerPath)

          const workerDigest = await artifactDigest(canonicalRoot, stagedWorkerPath)
          let assemblyDigest = workerDigest
          let cachedShimPath = cachedWorkerPath
          if (finalized.shimCompiled) {
            const canonicalShimOutDir = await resolveContainedPath(activeStagingRoot, staged.shimOutputDir, {}, { allowRoot: true })
            const stagedShimPath = await resolveContainedPath(canonicalShimOutDir, `${safeAsm}.dll`)
            cachedShimPath = await resolveContainedPath(canonicalRoot, `.varia/script-cache/${memoKey}/${safeAsm}.dll`)
            assemblyDigest = await artifactDigest(canonicalRoot, stagedShimPath)
            await copyFile(stagedShimPath, cachedShimPath)
          }

          const memoRecord: MemoizedScriptBuildArtifact = {
            projectId: project.projectId,
            canonicalRoot,
            memoKey,
            tier: 'TierB',
            assemblyPath: cachedShimPath,
            assemblyDigest,
            workerDigest,
            assemblyName: safeAsm,
            tierBWorkerPath: cachedWorkerPath,
            tierBWorkerFileName: workerFileName,
            tierBDeliveryMode: staged.deliveryMode
          }
          completed.set(cacheKey, memoRecord)
          compiledScripts.push({
            packageName: pkgFileName,
            targetId: script.targetId,
            tier: 'TierB',
            assemblySha256: assemblyDigest,
            tierBWorkerSha256: workerDigest,
            assemblyPath: memoRecord.assemblyPath,
            assemblyName: memoRecord.assemblyName,
            tierBWorkerPath: memoRecord.tierBWorkerPath,
            tierBWorkerFileName: memoRecord.tierBWorkerFileName,
            tierBDeliveryMode: memoRecord.tierBDeliveryMode
          })
        } else {
          const staged = await this.deps.session.invokeBackend('ssisStudio.scripts.stageTierA', {
            rootPath: canonicalRoot,
            stagingRoot: activeStagingRoot,
            sourcePath: script.sourcePath,
            targetServerVersion,
            ...(allowInstalledFallback ? { allowInstalledFallback } : {}),
            ...packageContext,
            targetId: script.targetId,
            vstaProjectNameOverride: script.vstaProjectName,
            targetServerVersionOverride: targetServerVersion
          }, requestId)

          const scriptBuildId = randomUUID()
          if (requestId && this.deps.session.isRequestCancelled?.(requestId)) {
            throw makeCodedError('BUILD_CANCELLED', 'SSIS script build was canceled.')
          }
          const unregisterCancel = requestId
            ? this.deps.session.registerCancelHook?.(requestId, () => { void buildRunner.cancel?.(scriptBuildId) })
            : undefined
          let buildResult
          try {
            buildResult = await buildRunner.runTierABuild({
              buildId: scriptBuildId,
              projectId: project.projectId,
              workspaceRoot: canonicalRoot,
              stagingDir: staged.stagingDir,
              projectFilePath: staged.projectFilePath,
              nuGetConfigPath: staged.nuGetConfigPath,
              targetServerVersion
            })
          } finally {
            unregisterCancel?.()
          }
          if (!buildResult.ok) {
            throw scriptBuildError(buildResult, script, pkgFileName, project.projectId, pkg.id, staged.stagingDir, tierAReferenceNote(targetServerVersion, staged))
          }

          const finalized = await this.deps.session.invokeBackend('ssisStudio.scripts.finalizeTierA', {
            rootPath: canonicalRoot,
            stagingRoot: activeStagingRoot,
            outputDir: staged.outputDir,
            sourcePath: script.sourcePath,
            vstaProjectName: staged.vstaProjectName
          }, requestId)

          const dllFileName = finalized.assemblyName.endsWith('.dll') ? finalized.assemblyName : `${finalized.assemblyName}.dll`
          const canonicalOutDir = await resolveContainedPath(activeStagingRoot, staged.outputDir, {}, { allowRoot: true })
          const stagedDllPath = await resolveContainedPath(canonicalOutDir, dllFileName)
          const cachedDllPath = await resolveContainedPath(canonicalRoot, `.varia/script-cache/${memoKey}/${dllFileName}`)
          await copyFile(stagedDllPath, cachedDllPath)

          const memoRecord: MemoizedScriptBuildArtifact = {
            projectId: project.projectId,
            canonicalRoot,
            memoKey,
            tier: 'TierA',
            assemblyPath: cachedDllPath,
            assemblyDigest: await artifactDigest(canonicalRoot, stagedDllPath),
            assemblyName: finalized.assemblyName
          }
          completed.set(cacheKey, memoRecord)
          compiledScripts.push({
            packageName: pkgFileName,
            targetId: script.targetId,
            tier: 'TierA',
            assemblySha256: memoRecord.assemblyDigest,
            assemblyPath: memoRecord.assemblyPath,
            assemblyName: memoRecord.assemblyName
          })
        }
      }
    }

    // Do not cache a compiler result under a key read before a concurrent save.
    for (const verify of verifyInputs) await verify()
    for (const record of completed.values()) this.rememberScriptBuild(record)
    return { scripts: compiledScripts, targetServerVersion: version }
  }

  // The backend consumes paths, so keep all of a batch's assemblies until it has read them.
  private holdScriptCache() {
    this.activeScriptBuilds++
    return { [Symbol.dispose]: () => {
      this.activeScriptBuilds--
      this.pruneScriptCache()
    } }
  }

  private rememberScriptBuild(record: MemoizedScriptBuildArtifact): void {
    const cacheKey = `${record.canonicalRoot}\0${record.memoKey}`
    this.scriptBuildCache.delete(cacheKey)
    this.scriptBuildCache.set(cacheKey, record)
    this.pruneScriptCache()
  }

  private pruneScriptCache(): void {
    if (this.activeScriptBuilds) return
    while (this.scriptBuildCache.size > MAX_MEMOIZED_SCRIPT_BUILDS) {
      const oldestKey = this.scriptBuildCache.keys().next().value
      if (oldestKey !== undefined) {
        const evicted = this.scriptBuildCache.get(oldestKey)
        this.scriptBuildCache.delete(oldestKey)
        if (evicted && /^[a-f0-9]{64}$/i.test(evicted.memoKey)) {
          void resolveContainedPath(evicted.canonicalRoot, `.varia/script-cache/${evicted.memoKey}`)
            .then(async dir => {
              if (this.activeScriptBuilds || this.scriptBuildCache.has(oldestKey)
                || dir !== join(evicted.canonicalRoot, '.varia', 'script-cache', evicted.memoKey)) return
              await rm(dir, { recursive: true, force: true })
            })
            .catch(() => {})
        }
      }
    }
  }

  async listCatalog(input: SsisListCatalogInput): Promise<SsisDiffDeployView> {
    this.assertSqlServerConnection('ssisStudio.diffDeploy', input.connectionId)
    const res = await this.deps.session.invokeBackend('ssisStudio.diffDeploy', {
      connectionId: input.connectionId,
      listCatalogOnly: true,
      includeCatalogList: true
    }, input.requestId)
    return res
  }

  async diffDeploy(input: SsisDiffDeployInput): Promise<SsisDiffDeployView> {
    this.assertSqlServerConnection('ssisStudio.diffDeploy', input.connectionId)
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'Pre-Deploy Diff requires an open .dtproj project.')
    }

    let ispacPath: string | undefined
    if (input.artifactId) {
      const artifact = this.artifacts.get(input.artifactId)
      if (artifact && artifact.projectId === input.projectId) {
        ispacPath = artifact.ispacPath
      }
    }

    return this.deps.session.invokeBackend('ssisStudio.diffDeploy', {
      connectionId: input.connectionId,
      listCatalogOnly: false,
      includeCatalogList: true,
      rootPath: project.canonicalRoot,
      projectPath: project.canonicalPath,
      ...(ispacPath ? { ispacPath } : {}),
      ...(input.configuration ? { configuration: input.configuration } : {}),
      folderName: input.folderName,
      projectName: input.projectName,
      solutionSessionId: project.solutionSessionId,
      projectKey: project.projectKey
    }, input.requestId)
  }

  async deployProject(input: SsisDeployProjectInput): Promise<SsisDeployProjectView> {
    this.assertSqlServerConnection('ssisStudio.deployProject', input.connectionId)
    const project = this.deps.session.resolveConnectionProject(input.projectId)
    if (project.isStandalone) {
      throw makeCodedError('INVALID_PARAMS', 'SSISDB deployment requires an open .dtproj project.')
    }

    // 1. Main-process Workspace Trust Gate (hard refusal in Restricted Mode).
    const isTrusted = this.deps.trust ? await this.deps.trust.isTrusted(project.canonicalRoot) : false
    if (!isTrusted) {
      return {
        ok: false,
        folderName: input.folderName,
        projectName: input.projectName,
        folderCreated: false,
        ispacSizeBytes: 0,
        elapsedMs: 0,
        errorCode: 'SSIS_UNTRUSTED_WORKSPACE',
        errorMessage: 'Deploying to SSISDB is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.'
      }
    }

    // 2. Reuse matching built .ispac artifact (same project, configuration, protection level, password digest, and file present on disk)
    // or build a fresh .ispac into bin/ before streaming to SSISDB.
    const requestedConfiguration = input.configuration?.trim() || 'Development'
    const requestedPasswordDigest = digestBuildPassword(input.password)
    const candidate = input.artifactId ? this.artifacts.get(input.artifactId) : undefined
    const artifactMatches = !!candidate
      && candidate.projectId === input.projectId
      && candidate.configuration === requestedConfiguration
      && (!input.protectionLevel || candidate.protectionLevel === input.protectionLevel)
      && candidate.passwordDigest === requestedPasswordDigest
      && await fileExists(candidate.ispacPath)

    let artifact = artifactMatches ? candidate : undefined
    let tierBScripts: SsisBuildIspacView['tierBScripts'] | undefined = artifact?.tierBScripts
    let buildWarnings: readonly string[] | undefined = artifact?.warnings
    if (!artifact) {
      const built = await this.buildIspac({
        projectId: input.projectId,
        mode: 'ispac',
        ...(input.configuration ? { configuration: input.configuration } : {}),
        ...(input.protectionLevel ? { protectionLevel: input.protectionLevel } : {}),
        ...(input.password !== undefined ? { password: input.password } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {})
      })
      if (!built.artifactId) {
        throw new Error('Build completed without producing an .ispac archive.')
      }
      artifact = this.artifacts.get(built.artifactId)
      tierBScripts = built.tierBScripts
      buildWarnings = built.warnings
    }

    if (!artifact) {
      throw new Error('Built .ispac artifact is no longer available. Build again before deploying.')
    }

    // 3. Dedicated streaming RPC ssisStudio.deployProject (NEVER ssis.execute!).
    const deployed = await this.deps.session.invokeBackend('ssisStudio.deployProject', {
      connectionId: input.connectionId,
      rootPath: project.canonicalRoot,
      ispacPath: artifact.ispacPath,
      folderName: input.folderName,
      projectName: input.projectName,
      trusted: true,
      ...(input.createFolderIfMissing ? { createFolderIfMissing: true } : {})
    }, input.requestId)

    return {
      ...deployed,
      ...(tierBScripts ? { tierBScripts } : {}),
      ...(buildWarnings ? { warnings: buildWarnings } : {})
    }
  }

  async importProject(input: SsisImportProjectInput): Promise<SsisImportProjectView> {
    const destinationRoot = this.deps.session.resolvePickedFolder(input.locationId)
    if (!destinationRoot) {
      throw new SsisPathViolationError('Selected destination folder is no longer registered. Choose a folder again.')
    }

    let ispacPath: string | undefined
    if (input.source === 'ssisdb') {
      if (!input.connectionId) {
        throw makeCodedError('INVALID_PARAMS', 'A SQL Server connection is required for SSISDB import.')
      }
      this.assertSqlServerConnection('ssisStudio.importProject', input.connectionId)
    } else {
      const picked = input.ispacFileId ? this.pickedFiles.get(input.ispacFileId) : undefined
      if (!picked) {
        throw new SsisPathViolationError('Selected .ispac file is no longer registered. Choose a file again.')
      }
      ispacPath = picked.canonicalPath
    }

    const res = await this.deps.session.invokeBackend('ssisStudio.importProject', {
      source: input.source,
      destinationRoot,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.folderName ? { folderName: input.folderName } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(ispacPath ? { ispacPath } : {}),
      ...(input.projectNameOverride ? { projectNameOverride: input.projectNameOverride } : {}),
      ...(input.password !== undefined ? { password: input.password } : {}),
      cleanGitMode: input.cleanGitMode ?? true,
      extractScripts: input.extractScripts ?? true,
      createSolution: input.createSolution ?? true
    }, input.requestId)

    let workspace: SsisWorkspaceSnapshot | undefined
    if (res.ok && input.openAfterImport !== false) {
      const toOpen = res.solutionPath || res.projectFilePath
      if (toOpen) {
        workspace = await this.deps.session.openFromDialogPath(toOpen, input.requestId, input.mode)
      }
    }

    return {
      ok: res.ok,
      projectName: res.projectName,
      displayDestination: displayLocationOf(res.destinationRoot),
      protectionLevel: res.protectionLevel,
      targetServerVersion: res.targetServerVersion,
      importedPackages: res.importedPackages,
      importedConnectionManagers: res.importedConnectionManagers,
      projectParameterCount: res.projectParameterCount,
      extractedScriptCount: res.extractedScriptCount,
      totalUncompressedBytes: res.totalUncompressedBytes,
      elapsedMs: res.elapsedMs,
      warnings: res.warnings,
      ...(workspace ? { workspace } : {})
    }
  }

  private assertSqlServerConnection(
    method: 'ssisStudio.diffDeploy' | 'ssisStudio.deployProject' | 'ssisStudio.importProject',
    connectionId: string
  ): void {
    const provider = this.deps.providerOfConnection?.(connectionId)
    if (!methodAllows(method, provider)) {
      throw makeCodedError('UNSUPPORTED_PROVIDER', 'SSISDB deployment and import are only supported on SQL Server connections.')
    }
  }

  private rememberEntry<T>(map: Map<string, T>, key: string, value: T): void {
    map.set(key, value)
    if (map.size > MAX_TRACKED_HANDLES) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }
}

/** Registers PR 5A Build, Pre-Deploy Diff, Deploy, and Import IPC channels (`varia:ssis-studio-*`). */
export function registerSsisStudioDeployIpc(deps: SsisStudioDeployIpcDeps): SsisDeployCoordinator {
  const { ipcMain, trusted, getWindow } = deps
  const coordinator = new SsisDeployCoordinator(deps)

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

  register('varia:ssis-studio-build-ispac', async arg => {
    const input = ssisBuildIspacSchema.parse(arg)
    return coordinator.buildIspac(input)
  }, 'Could not build SSIS .ispac archive.')

  register('varia:ssis-studio-list-catalog', async arg => {
    const input = ssisListCatalogSchema.parse(arg)
    return coordinator.listCatalog(input)
  }, 'Could not list SSISDB catalog folders and projects.')

  register('varia:ssis-studio-diff-deploy', async arg => {
    const input = ssisDiffDeploySchema.parse(arg)
    return coordinator.diffDeploy(input)
  }, 'Could not compute Pre-Deploy Diff against SSISDB.')

  register('varia:ssis-studio-deploy-project', async arg => {
    const input = ssisDeployProjectSchema.parse(arg)
    return coordinator.deployProject(input)
  }, 'Could not deploy SSIS project to SSISDB.')

  register('varia:ssis-studio-pick-ispac-file', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: 'Select SSIS .ispac Archive to Import',
      properties: ['openFile'],
      filters: [{ name: 'SSIS Project Deployment Archives', extensions: ['ispac'] }]
    }
    const picked = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (picked.canceled || picked.filePaths.length === 0) return null
    return coordinator.registerPickedIspacFile(picked.filePaths[0])
  }, 'Could not select .ispac archive.')

  register('varia:ssis-studio-import-project', async arg => {
    const input = ssisImportProjectSchema.parse(arg)
    return coordinator.importProject(input)
  }, 'Could not import SSIS project.')

  return coordinator
}
