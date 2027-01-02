import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { ApiResult } from '../../shared/contracts'
import {
  scriptLangLimits,
  type ScriptLangFileInput,
  type ScriptLangSharedLibraryInput,
  type ScriptLangState
} from '../../shared/ssis-lang-host/methods'
import type { SsisTargetServerVersion } from '../../shared/ssis-studio/contracts.ts'
import {
  ssisScriptBuildCancelSchema,
  ssisScriptBuildTierASchema,
  ssisScriptBuildTierBSchema,
  ssisScriptCloseSchema,
  ssisScriptCreateFileSchema,
  ssisScriptDiagnosticsSchema,
  ssisScriptListCSharpLibrariesSchema,
  ssisScriptOpenSchema,
  ssisScriptPositionSchema,
  ssisScriptSaveFileSchema,
  ssisScriptSetTierSchema,
  ssisScriptUpdateManifestRefsSchema,
  ssisScriptUpdateSchema,
  ssisScriptVerifyNuGetSchema,
  type SsisNuGetVerifyCode,
  type SsisScriptBuildCancelInput,
  type SsisScriptBuildTierAInput,
  type SsisScriptBuildTierBInput,
  type SsisScriptCloseInput,
  type SsisScriptCompleteResult,
  type SsisScriptCreateFileInput,
  type SsisScriptCreateFileResult,
  type SsisScriptDefinitionResult,
  type SsisScriptDiagnosticsInput,
  type SsisScriptDiagnosticsResult,
  type SsisScriptEditorFile,
  type SsisScriptEditorSession,
  type SsisScriptHoverResult,
  type SsisScriptListCSharpLibrariesInput,
  type SsisScriptListCSharpLibrariesResult,
  type SsisScriptOpenInput,
  type SsisScriptPositionInput,
  type SsisScriptSaveFileInput,
  type SsisScriptSetTierInput,
  type SsisScriptSharedLibraryView,
  type SsisScriptTierABuildOutcome,
  type SsisScriptUpdateInput,
  type SsisScriptUpdateManifestRefsInput,
  type SsisScriptUpdateManifestRefsResult,
  type SsisScriptVerifyNuGetInput,
  type SsisScriptVerifyNuGetResult,
  type SsisSolutionCSharpLibraryView
} from '../../shared/ssis-studio/script-lang.ts'
import {
  defaultTierATargetFramework,
  defaultTierBDisplayName,
  defaultTierBTargetFramework,
  ssisScriptBuildLimits,
  type SsisProxyDeliveryMode,
  type SsisRuntimeDeploymentMode,
  type SsisScriptKind,
  type SsisScriptNuGetPackageRef,
  type SsisScriptSharedLibraryRef,
  type SsisScriptTier,
  type SsisStudioScriptMainMethods
} from '../../shared/ssis-studio/scripts.ts'
import { localXmlName, parseXmlElement, type XmlElementNode } from '../../shared/ssis-studio/editor-codecs.ts'
import type { ScriptLangSupervisor } from '../ssis-lang-host'
import { canonicalizeWorkspaceRoot, nativeRealpath, resolveContainedChild, resolveContainedPath, SsisPathViolationError, type SsisWorkspaceRegistry } from '../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../ssis-workspace-trust'
import { tierAReferenceNote, type ScriptBuildRunner } from './script-build-runner'
import { asFailure } from './failure'

export interface SsisScriptBackendClient {
  request<M extends
    | 'ssisStudio.scripts.discoverRefs'
    | 'ssisStudio.scripts.stageTierA'
    | 'ssisStudio.scripts.finalizeTierA'
    | 'ssisStudio.scripts.stageTierB'
    | 'ssisStudio.scripts.finalizeTierB'>(
    method: M,
    params: SsisStudioScriptMainMethods[M]['params']
  ): Promise<SsisStudioScriptMainMethods[M]['result']>
}

export interface SsisScriptEditorHostDeps {
  readonly scriptLang: Pick<ScriptLangSupervisor, 'request' | 'state'>
  readonly registry: Pick<SsisWorkspaceRegistry, 'get'>
  readonly trust: Pick<SsisWorkspaceTrustStore, 'isTrusted'>
  readonly buildRunner?: Pick<ScriptBuildRunner, 'runTierABuild'> & Partial<Pick<ScriptBuildRunner, 'runTierBBuild' | 'cancel'>>
  readonly backend?: SsisScriptBackendClient
  readonly bundledSdkDir?: string
  readonly fetchImpl?: typeof fetch
  readonly nugetVerifyTimeoutMs?: number
}

interface ParsedManifest {
  readonly kind?: SsisScriptKind
  readonly isShared?: boolean
  readonly vstaProjectName?: string | null
  readonly tier?: SsisScriptTier
  readonly targetFramework?: string
  readonly proxyDeliveryMode?: SsisProxyDeliveryMode
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
  readonly batchSize?: number
  readonly targetServerVersion?: SsisTargetServerVersion | null
  readonly packages?: readonly { readonly id: string; readonly version: string }[]
  readonly sharedLibraries?: readonly { readonly path: string; readonly targetFramework?: string }[]
}

interface TrackedSessionFile {
  readonly canonicalPath: string
  readonly readOnly: boolean
  readonly language: 'csharp' | 'json'
}

interface TrackedScriptSession {
  readonly sessionId: string
  readonly sourceKey: string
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
  readonly targetFramework: string
  readonly batchSize: number
  readonly vstaProjectName: string
  readonly targetServerVersion: SsisTargetServerVersion
  readonly isLinked: boolean
  readonly packageId?: string
  readonly targetId?: string
  version: number
  readonly files: Map<string, TrackedSessionFile>
  readonly editorFiles: SsisScriptEditorFile[]
  readonly packages: readonly SsisScriptNuGetPackageRef[]
  readonly sharedLibraries: readonly SsisScriptSharedLibraryView[]
  readonly referenceCount: number
  readonly referenceNames: readonly string[]
}

const syntheticContractAttributesCs = `// <auto-generated by Varia SSIS Studio — declared binding contract attributes />
#nullable disable
using System;

namespace Varia.Ssis.Contracts
{
    [AttributeUsage(AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
    public sealed class SsisInputAttribute : Attribute
    {
        public SsisInputAttribute() { }
        public SsisInputAttribute(string name) { Name = name; }
        public string Name { get; set; }
        public bool Required { get; set; } = true;
        public string Description { get; set; }
        public string DefaultValue { get; set; }
    }

    [AttributeUsage(AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
    public sealed class SsisOutputAttribute : Attribute
    {
        public SsisOutputAttribute() { }
        public SsisOutputAttribute(string name) { Name = name; }
        public string Name { get; set; }
        public bool Required { get; set; } = true;
        public string Description { get; set; }
    }

    [AttributeUsage(AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
    public sealed class InputColumnAttribute : Attribute
    {
        public InputColumnAttribute() { }
        public InputColumnAttribute(string name) { Name = name; }
        public string Name { get; set; }
        public bool Required { get; set; } = true;
        public bool ReadWrite { get; set; }
        public string Description { get; set; }
    }

    [AttributeUsage(AttributeTargets.Property, AllowMultiple = false, Inherited = true)]
    public sealed class OutputColumnAttribute : Attribute
    {
        public OutputColumnAttribute() { }
        public OutputColumnAttribute(string name) { Name = name; }
        public string Name { get; set; }
        public bool Required { get; set; } = true;
        public string Description { get; set; }
    }
}
`

function isSharedScriptSourcePath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase()
  return lower.startsWith('shared-scripts/') || lower === 'shared-scripts'
    || lower.startsWith('scripts/_shared/') || lower === 'scripts/_shared'
}

const maxEnumerateDepth = 16
const maxVisitedDirs = 512
const maxCSharpFileBytes = scriptLangLimits.maxFileChars * 4
const skippedFolders = new Set(['.git', 'bin', 'obj', 'node_modules'])
const skippedSolutionLibFolders = new Set([
  '.git', 'bin', 'obj', 'node_modules', 'scripts', 'shared-scripts', 'blueprints', '.varia'
])
const maxSolutionLibDepth = 10
const maxSolutionLibs = 128
const maxCsprojBytes = 256 * 1024
const maxNuGetResponseBytes = 1024 * 1024
const defaultNuGetVerifyTimeoutMs = 10_000
const nugetFlatContainerOrigin = 'https://api.nuget.org'
const nugetFlatContainerPrefix = '/v3-flatcontainer/'
const scriptFileReservedNames = new Set([
  'con', 'prn', 'aux', 'nul',
  'com0', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt0', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
])

function pathsOverlap(dirA: string, dirB: string): boolean {
  const relAtoB = relative(dirA, dirB)
  const relBtoA = relative(dirB, dirA)
  return relAtoB === ''
    || (!isParentRelative(relAtoB) && !isAbsolute(relAtoB))
    || (!isParentRelative(relBtoA) && !isAbsolute(relBtoA))
}

function normalizeManifestSharedLibraries(raw: unknown): SsisScriptSharedLibraryRef[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SsisScriptSharedLibraryRef[] = []
  for (const item of raw) {
    if (out.length >= ssisScriptBuildLimits.maxSharedLibraries) break
    if (!item || typeof item !== 'object') continue
    const path = typeof (item as { path?: unknown }).path === 'string' ? (item as { path: string }).path.trim() : ''
    if (!path) continue
    const key = path.replace(/\\/g, '/').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const rawTfm = (item as { targetFramework?: unknown }).targetFramework
    const targetFramework = typeof rawTfm === 'string' && rawTfm.trim() ? rawTfm.trim() : undefined
    out.push({ path, ...(targetFramework ? { targetFramework } : {}) })
  }
  return out
}

function normalizeManifestPackages(raw: unknown): SsisScriptNuGetPackageRef[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SsisScriptNuGetPackageRef[] = []
  for (const item of raw) {
    if (out.length >= ssisScriptBuildLimits.maxPackageReferences) break
    if (!item || typeof item !== 'object') continue
    const id = typeof (item as { id?: unknown }).id === 'string' ? (item as { id: string }).id.trim() : ''
    const version = typeof (item as { version?: unknown }).version === 'string' ? (item as { version: string }).version.trim() : ''
    if (!id || !version) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id, version })
  }
  return out
}

function extractCsprojTargetFrameworks(xmlText: string): { readonly targetFramework?: string; readonly targetFrameworks: readonly string[] } {
  const root = parseXmlElement(xmlText)
  if (!root) return { targetFrameworks: [] }
  const tfms: string[] = []
  const seen = new Set<string>()
  const visit = (node: XmlElementNode) => {
    const local = localXmlName(node.name).toLowerCase()
    if (local === 'targetframework') {
      const val = node.text.trim()
      if (val && !seen.has(val.toLowerCase())) {
        seen.add(val.toLowerCase())
        tfms.push(val)
      }
      return
    }
    if (local === 'targetframeworks') {
      for (const part of node.text.split(';')) {
        const val = part.trim()
        if (val && !seen.has(val.toLowerCase())) {
          seen.add(val.toLowerCase())
          tfms.push(val)
        }
      }
      return
    }
    for (const child of node.children) visit(child)
  }
  visit(root)
  return {
    ...(tfms[0] ? { targetFramework: tfms[0] } : {}),
    targetFrameworks: tfms
  }
}

function extractNuspecDependencyTfms(nuspecXml: string): readonly string[] {
  const root = parseXmlElement(nuspecXml)
  if (!root) return []
  const tfms: string[] = []
  const seen = new Set<string>()
  const findChild = (node: XmlElementNode, localLower: string) =>
    node.children.find(c => localXmlName(c.name).toLowerCase() === localLower)
  const metadata = localXmlName(root.name).toLowerCase() === 'metadata'
    ? root
    : findChild(root, 'metadata')
  const dependencies = metadata ? findChild(metadata, 'dependencies') : undefined
  if (!dependencies) return []
  for (const child of dependencies.children) {
    if (localXmlName(child.name).toLowerCase() !== 'group') continue
    let tfm: string | undefined
    for (const [k, v] of Object.entries(child.attributes)) {
      if (localXmlName(k).toLowerCase() === 'targetframework') {
        tfm = v.trim()
        break
      }
    }
    if (tfm && !seen.has(tfm.toLowerCase())) {
      seen.add(tfm.toLowerCase())
      tfms.push(tfm)
    }
  }
  return tfms
}

function normalizeNuGetTfmToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\./, '').replace(/\s+/g, '')
}

function isTierACompatibleTfm(raw: string): boolean {
  const tfm = normalizeNuGetTfmToken(raw)
  if (tfm === 'any' || tfm === 'netstandard2.0' || tfm.startsWith('netstandard1.')) return true
  if (/^net(20|35|40|45|451|452|46|461|462|47|471|472)$/.test(tfm)) return true
  const netFx = /^netframework(\d+)\.(\d+)(?:\.(\d+))?$/.exec(tfm)
  if (netFx) {
    const major = Number.parseInt(netFx[1]!, 10)
    const minor = Number.parseInt(netFx[2]!, 10)
    const patch = netFx[3] ? Number.parseInt(netFx[3], 10) : 0
    if (major < 4) return true
    if (major === 4 && (minor < 7 || (minor === 7 && patch <= 2))) return true
  }
  return false
}

function isTierBCompatibleTfm(raw: string): boolean {
  const tfm = normalizeNuGetTfmToken(raw)
  if (tfm === 'any' || tfm === 'netstandard2.0' || tfm === 'netstandard2.1' || tfm.startsWith('netstandard1.')) return true
  if (tfm.startsWith('netcoreapp') || tfm.startsWith('netcore')) return true
  const modern = /^net(\d+)\.0(?:-[a-z0-9.]+)?$/.exec(tfm)
  if (modern) {
    const major = Number.parseInt(modern[1]!, 10)
    return major >= 5 && major <= 11
  }
  return false
}

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message.toLowerCase()
  if (msg.includes('redirect')) return true
  const cause = (error as { cause?: unknown }).cause
  if (cause instanceof Error && cause.message.toLowerCase().includes('redirect')) return true
  return false
}

function isAbortFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || error.name === 'TimeoutError'
}

function assertNuGetFlatContainerUrl(rawUrl: string, expectedPathname: string): URL {
  const parsed = new URL(rawUrl)
  if (
    parsed.origin !== nugetFlatContainerOrigin
    || parsed.protocol !== 'https:'
    || parsed.hostname !== 'api.nuget.org'
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || !parsed.pathname.startsWith(nugetFlatContainerPrefix)
    || parsed.pathname !== expectedPathname
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new SsisPathViolationError('NuGet verification URL failed strict host allowlist validation.')
  }
  return parsed
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: 'RESPONSE_TOO_LARGE' }> {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      return { ok: false, code: 'RESPONSE_TOO_LARGE' }
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return { ok: false, code: 'RESPONSE_TOO_LARGE' }
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock?.()
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') }
  }

  const buf = Buffer.from(await response.arrayBuffer())
  if (buf.byteLength > maxBytes) {
    return { ok: false, code: 'RESPONSE_TOO_LARGE' }
  }
  return { ok: true, text: buf.toString('utf8') }
}

function normalizeVisitedDirKey(absPath: string): string {
  return process.platform === 'linux' ? absPath : absPath.toLowerCase()
}

function isParentRelative(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath)
  return rel !== '' && !isParentRelative(rel) && !isAbsolute(rel) && !rel.startsWith('/') && !rel.startsWith('\\')
}

function isGeneratedReadOnlyFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  return lower.endsWith('.g.cs') || lower === 'bufferwrapper.cs' || lower === 'componentwrapper.cs'
}

// TierBProjectStager omits these root-level Tier A wrappers. Keep the files on disk for a switch
// back to Tier A, but leave them out of both the editor model list and the worker's Roslyn project.
const tierAWrappers = new Set(['bufferwrapper.cs', 'componentwrapper.cs', 'bufferwrapper.g.cs', 'componentwrapper.g.cs', 'dtsvariables.g.cs'])

function sanitizeIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[^A-Za-z_]+/, '')
  return (cleaned || fallback).slice(0, 64)
}

function fileKey(projectId: string, relativePath: string): string {
  return `${projectId.toLowerCase()}::${relativePath.replace(/\\/g, '/').toLowerCase()}`
}

export const maxScriptSessions = scriptLangLimits.maxSessions

function scriptSourceKey(projectId: string, normalizedSourcePath: string): string {
  const norm = normalizedSourcePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return `${projectId}\0${process.platform === 'linux' ? norm : norm.toLowerCase()}`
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
  out: EnumeratedSourceFile[],
  visitedDirs: Set<string> = new Set<string>()
): Promise<void> {
  if (depth > maxEnumerateDepth) {
    throw new SsisPathViolationError(`Directory depth exceeds maximum of ${maxEnumerateDepth}.`)
  }
  const dirKey = normalizeVisitedDirKey(currentDir)
  if (visitedDirs.has(dirKey) || visitedDirs.size >= maxVisitedDirs) return
  visitedDirs.add(dirKey)

  const entries = await readdir(currentDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    if (visitedDirs.size >= maxVisitedDirs) break
    if (skippedFolders.has(entry.name.toLowerCase())) continue
    const child = await resolveContainedChild(canonicalRoot, currentDir, entry.name)
    if (!isStrictlyInside(baseDir, child.canonicalPath)) {
      throw new SsisPathViolationError(`Path '${entry.name}' escapes its containing script or shared library directory.`)
    }
    if (child.isDirectory) {
      await enumerateCSharpFiles(canonicalRoot, baseDir, child.canonicalPath, depth + 1, maxTotalFiles, out, visitedDirs)
    } else if (child.isFile && extname(entry.name).toLowerCase() === '.cs') {
      if (out.length >= maxTotalFiles) {
        throw new Error(`Script exceeds maximum of ${scriptLangLimits.maxFilesPerSession} source files.`)
      }
      if (child.size > maxCSharpFileBytes) {
        throw new Error(`File '${entry.name}' exceeds maximum size limit (${maxCSharpFileBytes} bytes).`)
      }
      const relFromBase = relative(baseDir, child.canonicalPath).replace(/\\/g, '/')
      out.push({ relativePath: relFromBase, canonicalPath: child.canonicalPath, size: child.size })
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
const MAX_PRE_CANCELLED_EDITOR_BUILDS = 512

export class SsisScriptEditorHost {
  private readonly sessions = new Map<string, TrackedScriptSession>()
  private readonly inFlightOpens = new Map<string, Promise<SsisScriptEditorSession>>()
  private readonly inFlightBuilds = new Map<string, { readonly projectId: string; readonly token: symbol }>()
  private readonly cancelledBuildIds = new Set<string>()
  private resetEpoch = 0
  private readonly projectEpochs = new Map<string, number>()

  constructor(private readonly deps: SsisScriptEditorHostDeps) {}

  private toSessionView(tracked: TrackedScriptSession, trusted: boolean): SsisScriptEditorSession {
    return {
      sessionId: tracked.sessionId,
      projectId: tracked.projectId,
      packageName: tracked.packageName,
      scriptName: tracked.scriptName,
      kind: tracked.kind,
      tier: tracked.tier,
      proxyDeliveryMode: tracked.proxyDeliveryMode,
      runtimeDeployment: tracked.runtimeDeployment,
      targetFramework: tracked.targetFramework,
      batchSize: tracked.batchSize,
      targetServerVersion: tracked.targetServerVersion,
      sourcePath: tracked.sourcePath,
      trusted,
      version: tracked.version,
      files: tracked.editorFiles.map(f => ({ ...f })),
      packages: tracked.packages,
      sharedLibraries: tracked.sharedLibraries,
      referenceCount: tracked.referenceCount,
      referenceNames: tracked.referenceNames,
      isLinked: tracked.isLinked,
      ...(tracked.packageId ? { packageId: tracked.packageId } : {}),
      ...(tracked.targetId ? { targetId: tracked.targetId } : {})
    }
  }

  private findBySourceKey(dedupeKey: string): TrackedScriptSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.sourceKey === dedupeKey) return session
    }
    return undefined
  }

  private updateTrackedFileContent(session: TrackedScriptSession, projectId: string, relativePath: string, content: string, version: number): void {
    session.version = version
    const targetKey = fileKey(projectId, relativePath)
    for (let i = 0; i < session.editorFiles.length; i++) {
      const f = session.editorFiles[i]!
      if (fileKey(f.projectId, f.relativePath) === targetKey) {
        session.editorFiles[i] = { ...f, content }
        break
      }
    }
  }

  private rememberCancelledBuild(buildId: string): void {
    this.cancelledBuildIds.delete(buildId)
    this.cancelledBuildIds.add(buildId)
    if (this.cancelledBuildIds.size > MAX_PRE_CANCELLED_EDITOR_BUILDS) {
      const oldest = this.cancelledBuildIds.keys().next().value
      if (oldest !== undefined) this.cancelledBuildIds.delete(oldest)
    }
  }

  private consumeCancelledBuild(buildId: string): boolean {
    return this.cancelledBuildIds.delete(buildId)
  }

  getLangHostState(): ScriptLangState {
    return this.deps.scriptLang.state
  }

  /** Synchronous trusted lookup of an active script session's owning project and normalized relative `sourcePath` for Hot Exit v5. */
  getSessionSourceInfo(sessionId: string): Pick<TrackedScriptSession, 'projectId' | 'sourcePath' | 'packageId' | 'targetId'> | undefined {
    const tracked = this.sessions.get(sessionId)
    if (!tracked) return undefined
    const { projectId, sourcePath, packageId, targetId } = tracked
    return { projectId, sourcePath, packageId, targetId }
  }

  async openScript(rawInput: SsisScriptOpenInput): Promise<SsisScriptEditorSession> {
    const input = ssisScriptOpenSchema.parse(rawInput)
    const handleId = input.projectId ?? input.packageId!
    const startResetEpoch = this.resetEpoch
    const startProjectEpoch = this.projectEpochs.get(handleId) ?? 0
    const handle = this.deps.registry.get(handleId)
    if (!handle) {
      throw new SsisPathViolationError('Selected SSIS project or package handle is no longer registered.')
    }

    const canonicalRoot = await canonicalizeWorkspaceRoot(handle.canonicalRoot)
    const projectDir = (handle.kind === 'project' || handle.kind === 'standalone' || handle.kind === 'file') && handle.canonicalPath
      ? await canonicalizeWorkspaceRoot(dirname(handle.canonicalPath))
      : canonicalRoot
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
    if (this.resetEpoch !== startResetEpoch || (this.projectEpochs.get(handleId) ?? 0) !== startProjectEpoch) {
      throw new Error('SSIS workspace or project closed while opening C# script session.')
    }
    const normalizedSourcePath = relative(canonicalRoot, scriptDir).replace(/\\/g, '/')
    const dedupeKey = scriptSourceKey(handleId, normalizedSourcePath)

    // Deduplicate concurrent or repeat opens for the same (handleId, normalizedSourcePath).
    const existing = this.findBySourceKey(dedupeKey)
    if (existing) {
      const trusted = await this.deps.trust.isTrusted(existing.canonicalRoot)
      if (this.resetEpoch !== startResetEpoch || (this.projectEpochs.get(handleId) ?? 0) !== startProjectEpoch) {
        throw new Error('SSIS workspace or project closed while opening C# script session.')
      }
      if (this.sessions.get(existing.sessionId) === existing) {
        return this.toSessionView(existing, trusted)
      }
    }
    const existingInFlight = this.inFlightOpens.get(dedupeKey)
    if (existingInFlight) {
      return existingInFlight
    }
    if (this.sessions.size + this.inFlightOpens.size >= maxScriptSessions) {
      throw new Error(`Maximum of ${maxScriptSessions} concurrent C# script editor sessions reached. Close an open script tab before opening another.`)
    }

    const openPromise = this.openScriptInternal(input, handleId, handle, canonicalRoot, scriptDir, normalizedSourcePath, dedupeKey, startResetEpoch, startProjectEpoch)
    this.inFlightOpens.set(dedupeKey, openPromise)
    try {
      return await openPromise
    } finally {
      if (this.inFlightOpens.get(dedupeKey) === openPromise) {
        this.inFlightOpens.delete(dedupeKey)
      }
    }
  }

  private async openScriptInternal(
    input: SsisScriptOpenInput,
    handleId: string,
    handle: { readonly id: string; readonly kind: string },
    canonicalRoot: string,
    scriptDir: string,
    normalizedSourcePath: string,
    dedupeKey: string,
    startResetEpoch: number,
    startProjectEpoch: number
  ): Promise<SsisScriptEditorSession> {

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

    const manifestPackages = normalizeManifestPackages(manifest.packages)
    const isLinked = manifest.isShared === true || isSharedScriptSourcePath(normalizedSourcePath)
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

    const discovered: EnumeratedSourceFile[] = []
    await enumerateCSharpFiles(canonicalRoot, scriptDir, scriptDir, 0, scriptLangLimits.maxFilesPerSession, discovered)
    const primaryCsPaths = tier === 'tierB'
      ? discovered.filter(file => !tierAWrappers.has(file.relativePath.toLowerCase()) && !(isLinked && file.relativePath.toLowerCase().endsWith('.g.cs')))
      : discovered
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
      if (pathsOverlap(libDir, scriptDir)) continue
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

      const normalizedLibManifestPath = relative(canonicalRoot, resolvedTarget).replace(/\\/g, '/')
      if (libFiles.length > 0) {
        langSharedLibs.push({
          projectId: libProjectId,
          name: libName,
          rootRelativePath: libRelRoot,
          files: libFiles
        })
      }
      sharedLibViews.push({
        projectId: libProjectId,
        name: libName,
        rootRelativePath: libRelRoot,
        fileCount: libFiles.length,
        manifestPath: normalizedLibManifestPath,
        ...(typeof lib.targetFramework === 'string' && lib.targetFramework.trim() ? { targetFramework: lib.targetFramework.trim() } : {})
      })
    }

    // For linked shared scripts using [SsisInput]/[SsisOutput]/[InputColumn]/[OutputColumn] without
    // declaring the attribute types in source, inject read-only VariaContractAttributes.g.cs in Roslyn memory only.
    const definesAttrsInSource = langPrimaryFiles.some(f => /class\s+(?:SsisInput|SsisOutput|InputColumn|OutputColumn)Attribute\b/.test(f.content))
    const usesContractAttrs = langPrimaryFiles.some(f => /\[(?:SsisInput|SsisOutput|InputColumn|OutputColumn)(?:Attribute)?\b/.test(f.content))
    if ((isLinked || usesContractAttrs) && !definesAttrsInSource && totalFiles < scriptLangLimits.maxFilesPerSession) {
      langPrimaryFiles.push({
        relativePath: 'VariaContractAttributes.g.cs',
        content: syntheticContractAttributesCs,
        readOnly: true
      })
    }

    // Use the same metadata discovery and target version as stageTierA. Never accept reference paths
    // from the renderer or a workspace manifest. Tier B has a separate SDK provider.
    const discovery = tier === 'tierA'
      ? await this.deps.backend?.request('ssisStudio.scripts.discoverRefs', { targetServerVersion, allowInstalledFallback: true }).catch(() => undefined)
      : undefined
    const allowlistedReferencePaths = discovery?.resolved?.map(ref => ref.filePath) ?? []
    const cancelledByClose = () => this.resetEpoch !== startResetEpoch
      || (this.projectEpochs.get(handleId) ?? 0) !== startProjectEpoch
    if (cancelledByClose()) throw new Error('Script editor session was closed while opening.')

    let generation = 0
    const opened = await this.deps.scriptLang.request('scriptLang.openSession', {
      projectName,
      targetFramework,
      tier,
      targetServerVersion,
      files: langPrimaryFiles,
      ...(allowlistedReferencePaths.length > 0 ? { allowlistedReferencePaths, optionalReferences: true } : {}),
      ...(langSharedLibs.length > 0 ? { sharedLibraries: langSharedLibs } : {})
    }, {
      onSent: (_id, gen) => { generation = gen }
    })

    const trusted = await this.deps.trust.isTrusted(canonicalRoot)
    if (cancelledByClose()) {
      void this.deps.scriptLang.request('scriptLang.closeSession', { sessionId: opened.sessionId }, { generation }).catch(() => {})
      throw new Error('Script editor session was closed while opening.')
    }

    const effectivePackageId = input.packageId ?? (handle.kind === 'standalone' ? handle.id : undefined)
    const tracked: TrackedScriptSession = {
      sessionId: opened.sessionId,
      sourceKey: dedupeKey,
      generation,
      projectId: handleId,
      canonicalRoot,
      sourcePath: normalizedSourcePath,
      scriptName: rawScriptName,
      packageName: input.packageName ?? '',
      kind,
      tier,
      proxyDeliveryMode,
      runtimeDeployment,
      targetFramework,
      batchSize,
      vstaProjectName: manifest.vstaProjectName || projectName,
      targetServerVersion,
      isLinked,
      ...(effectivePackageId ? { packageId: effectivePackageId } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
      version: opened.version,
      files: trackedFiles,
      editorFiles,
      packages: manifestPackages,
      sharedLibraries: sharedLibViews,
      referenceCount: opened.referenceCount,
      referenceNames: opened.referenceNames
    }
    this.sessions.set(opened.sessionId, tracked)

    return this.toSessionView(tracked, trusted)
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
    const updated = await this.deps.scriptLang.request('scriptLang.updateDocument', {
      sessionId: input.sessionId,
      projectId: input.projectId,
      relativePath: input.relativePath,
      content: input.content
    }, { generation: session.generation })
    if (this.sessions.get(session.sessionId) === session) {
      this.updateTrackedFileContent(session, input.projectId, input.relativePath, input.content, updated.version)
    }
    return updated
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

    if (this.sessions.get(session.sessionId) === session) {
      this.updateTrackedFileContent(session, input.projectId, input.relativePath, normalizedContent, version)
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
    const startResetEpoch = this.resetEpoch
    const startProjectEpoch = this.projectEpochs.get(session.projectId) ?? 0

    const cancelledOutcome = (): SsisScriptTierABuildOutcome => ({
      ok: false,
      buildId,
      code: 'BUILD_CANCELLED',
      error: 'SSIS script build was canceled.',
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      outputTruncated: false,
      diagnostics: [],
      warnings: []
    })

    const isBuildAborted = (): boolean => (
      this.consumeCancelledBuild(buildId)
      || this.resetEpoch !== startResetEpoch
      || (this.projectEpochs.get(session.projectId) ?? 0) !== startProjectEpoch
    )

    if (isBuildAborted()) return cancelledOutcome()

    const buildToken = Symbol(buildId)
    this.inFlightBuilds.set(buildId, { projectId: session.projectId, token: buildToken })
    try {
      const trusted = await this.deps.trust.isTrusted(session.canonicalRoot)
      if (isBuildAborted()) return cancelledOutcome()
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

      const rawStagingRoot = await mkdtemp(join(tmpdir(), 'varia-ssis-stage-'))
      let stagingRoot = rawStagingRoot
      try {
        stagingRoot = await nativeRealpath(rawStagingRoot)
        if (isBuildAborted()) return cancelledOutcome()
        const staged = await this.deps.backend.request('ssisStudio.scripts.stageTierA', {
          rootPath: session.canonicalRoot,
          stagingRoot,
          sourcePath: session.sourcePath,
          targetServerVersion: session.targetServerVersion,
          allowInstalledFallback: true,
          ...(session.isLinked ? { vstaProjectNameOverride: session.vstaProjectName } : {})
        })
        const referenceNote = tierAReferenceNote(session.targetServerVersion, staged)

        if (isBuildAborted()) return cancelledOutcome()

        const buildResult = await this.deps.buildRunner.runTierABuild({
          buildId,
          projectId: session.projectId,
          workspaceRoot: session.canonicalRoot,
          stagingDir: staged.stagingDir,
          projectFilePath: staged.projectFilePath,
          nuGetConfigPath: staged.nuGetConfigPath,
          targetServerVersion: session.targetServerVersion
        })

        if (isBuildAborted()) return cancelledOutcome()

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
            referenceNote,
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

        if (isBuildAborted()) return cancelledOutcome()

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
          referenceNote,
          missingReferences: staged.missingReferences
        }
      } catch (error) {
        if (isBuildAborted()) return cancelledOutcome()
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
    } finally {
      if (this.inFlightBuilds.get(buildId)?.token === buildToken) {
        this.inFlightBuilds.delete(buildId)
      }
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

    let rawManifest: Record<string, unknown> = session.isLinked
      ? {
          schemaVersion: 1,
          kind: session.kind,
          isShared: true,
          language: 'CSharp',
          entryPoint: 'Main'
        }
      : {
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
    if (session.isLinked || rawManifest.isShared === true) {
      // Keep shared varia.script.json strictly free of package-specific vstaProjectName & targetServerVersion.
      rawManifest.isShared = true
      delete rawManifest.vstaProjectName
      delete rawManifest.targetServerVersion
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
      ...(session.packageId ? { packageId: session.packageId } : {}),
      ...(session.targetId ? { targetId: session.targetId } : {}),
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
    const startResetEpoch = this.resetEpoch
    const startProjectEpoch = this.projectEpochs.get(session.projectId) ?? 0

    const cancelledOutcome = (): SsisScriptTierABuildOutcome => ({
      ok: false,
      buildId,
      code: 'BUILD_CANCELLED',
      error: 'SSIS script build was canceled.',
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      outputTruncated: false,
      diagnostics: [],
      warnings: [],
      tier: 'tierB'
    })

    const isBuildAborted = (): boolean => (
      this.consumeCancelledBuild(buildId)
      || this.resetEpoch !== startResetEpoch
      || (this.projectEpochs.get(session.projectId) ?? 0) !== startProjectEpoch
    )

    if (isBuildAborted()) return cancelledOutcome()

    const buildToken = Symbol(buildId)
    this.inFlightBuilds.set(buildId, { projectId: session.projectId, token: buildToken })
    try {
      const trusted = await this.deps.trust.isTrusted(session.canonicalRoot)
      if (isBuildAborted()) return cancelledOutcome()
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

      const rawStagingRoot = await mkdtemp(join(tmpdir(), 'varia-ssis-stage-tierb-'))
      let stagingRoot = rawStagingRoot
      try {
        stagingRoot = await nativeRealpath(rawStagingRoot)
        if (isBuildAborted()) return cancelledOutcome()
        const deliveryMode = input.proxyDeliveryMode ?? session.proxyDeliveryMode
        const runtimeDeployment = input.runtimeDeployment ?? session.runtimeDeployment
        const staged = await this.deps.backend.request('ssisStudio.scripts.stageTierB', {
          rootPath: session.canonicalRoot,
          stagingRoot,
          sourcePath: session.sourcePath,
          bundledSdkDir: this.deps.bundledSdkDir,
          targetServerVersion: session.targetServerVersion,
          allowInstalledFallback: true,
          proxyDeliveryMode: deliveryMode,
          runtimeDeployment,
          ...(session.isLinked ? { vstaProjectNameOverride: session.vstaProjectName } : {})
        })

        if (isBuildAborted()) return cancelledOutcome()

        const effectiveRuntimeDeployment: SsisRuntimeDeploymentMode = staged.runtimeDeployment ?? runtimeDeployment
        const referenceNote = tierAReferenceNote(session.targetServerVersion, staged)
        const buildShim = staged.missingReferences.length === 0
        const buildResult = await this.deps.buildRunner.runTierBBuild({
          buildId,
          projectId: session.projectId,
          workspaceRoot: session.canonicalRoot,
          stagingDir: staged.stagingDir,
          workerProjectFilePath: staged.workerProjectFilePath,
          shimProjectFilePath: staged.shimProjectFilePath,
          nuGetConfigPath: staged.nuGetConfigPath,
          buildShim,
          runtimeDeployment: effectiveRuntimeDeployment,
          targetServerVersion: session.targetServerVersion
        })

        if (isBuildAborted()) return cancelledOutcome()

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
            referenceNote,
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

        if (isBuildAborted()) return cancelledOutcome()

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
          referenceNote,
          missingReferences: staged.missingReferences,
          tier: 'tierB',
          workerSha256Hex: finalized.workerSha256Hex,
          deliveryMode: staged.deliveryMode,
          runtimeDeployment: effectiveRuntimeDeployment,
          shimCompiled: finalized.shimCompiled,
          companionFileCount: finalized.companionFileCount
        }
      } catch (error) {
        if (isBuildAborted()) return cancelledOutcome()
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
    } finally {
      if (this.inFlightBuilds.get(buildId)?.token === buildToken) {
        this.inFlightBuilds.delete(buildId)
      }
    }
  }

  async cancelBuild(rawInput: SsisScriptBuildCancelInput): Promise<{ readonly buildId: string; readonly cancelled: boolean }> {
    const input = ssisScriptBuildCancelSchema.parse(rawInput)
    const wasInFlight = this.inFlightBuilds.has(input.buildId)
    this.rememberCancelledBuild(input.buildId)
    const runnerCancelled = this.deps.buildRunner?.cancel
      ? await this.deps.buildRunner.cancel(input.buildId)
      : false
    return { buildId: input.buildId, cancelled: runnerCancelled || wasInFlight }
  }

  /**
   * Atomically updates `packages` and/or `sharedLibraries` inside `varia.script.json`, preserving all other
   * manifest fields and keeping shared scripts free of `vstaProjectName`/`targetServerVersion`.
   * Reloads the Roslyn session when `sessionId` is open (NuGet packages remain build-time only and never
   * weaken `ScriptLangHost`'s allowlist).
   */
  async updateScriptManifestReferences(rawInput: SsisScriptUpdateManifestRefsInput): Promise<SsisScriptUpdateManifestRefsResult> {
    const input = ssisScriptUpdateManifestRefsSchema.parse(rawInput)
    let openSession: TrackedScriptSession | undefined
    let canonicalRoot: string
    let scriptDir: string
    let normalizedSourcePath: string

    if (input.sessionId) {
      openSession = this.requireSession(input.sessionId)
      canonicalRoot = openSession.canonicalRoot
      scriptDir = await resolveContainedPath(canonicalRoot, openSession.sourcePath)
      normalizedSourcePath = openSession.sourcePath
    } else {
      const handleId = input.projectId ?? input.packageId!
      const handle = this.deps.registry.get(handleId)
      if (!handle) {
        throw new SsisPathViolationError('Selected SSIS project or package handle is no longer registered.')
      }
      canonicalRoot = await canonicalizeWorkspaceRoot(handle.canonicalRoot)
      const projectDir = (handle.kind === 'project' || handle.kind === 'standalone' || handle.kind === 'file') && handle.canonicalPath
        ? await canonicalizeWorkspaceRoot(dirname(handle.canonicalPath))
        : canonicalRoot
      let resolvedInputPath = await resolveContainedPath(canonicalRoot, input.sourcePath!)
      let inputStat = await stat(resolvedInputPath).catch(() => null)
      if (!inputStat && projectDir !== canonicalRoot) {
        const projectCandidate = await resolveContainedPath(projectDir, input.sourcePath!)
        const containedInRoot = await resolveContainedPath(canonicalRoot, relative(canonicalRoot, projectCandidate))
        const projectStat = await stat(containedInRoot).catch(() => null)
        if (projectStat) {
          resolvedInputPath = containedInRoot
          inputStat = projectStat
        }
      }
      scriptDir = inputStat?.isFile()
        ? await resolveContainedPath(canonicalRoot, relative(canonicalRoot, dirname(resolvedInputPath)))
        : resolvedInputPath
      const scriptDirStat = inputStat?.isFile() ? await stat(scriptDir).catch(() => null) : inputStat
      if (!scriptDirStat || !scriptDirStat.isDirectory()) {
        throw new SsisPathViolationError(`Externalized script folder '${input.sourcePath}' does not exist.`)
      }
      normalizedSourcePath = relative(canonicalRoot, scriptDir).replace(/\\/g, '/')
    }

    const manifestRel = relative(canonicalRoot, join(scriptDir, 'varia.script.json'))
    const manifestPath = await resolveContainedPath(canonicalRoot, manifestRel)
    const isShared = openSession?.isLinked === true || isSharedScriptSourcePath(normalizedSourcePath)

    let rawManifest: Record<string, unknown> = isShared
      ? {
          schemaVersion: 1,
          kind: openSession?.kind ?? 'scriptTask',
          isShared: true,
          language: 'CSharp',
          tier: openSession?.tier ?? 'tierA',
          entryPoint: 'Main'
        }
      : {
          schemaVersion: 1,
          kind: openSession?.kind ?? 'scriptTask',
          vstaProjectName: openSession?.vstaProjectName ?? sanitizeIdentifier(basename(scriptDir), 'SsisScript'),
          language: 'CSharp',
          targetServerVersion: openSession?.targetServerVersion ?? 'SQLServer2022',
          tier: openSession?.tier ?? 'tierA',
          entryPoint: 'Main'
        }

    const existingText = await readFile(manifestPath, 'utf8').catch(() => null)
    if (existingText) {
      try {
        const parsed = JSON.parse(existingText) as Record<string, unknown>
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rawManifest = parsed
        }
      } catch {
        // Re-seed clean manifest if unreadable.
      }
    }

    if (isShared || rawManifest.isShared === true) {
      rawManifest.isShared = true
      delete rawManifest.vstaProjectName
      delete rawManifest.targetServerVersion
    }

    let finalPackages = normalizeManifestPackages(rawManifest.packages)
    if (input.packages !== undefined) {
      const seenPkgIds = new Set<string>()
      const deduped: SsisScriptNuGetPackageRef[] = []
      for (const pkg of input.packages) {
        const key = pkg.id.toLowerCase()
        if (seenPkgIds.has(key)) continue
        seenPkgIds.add(key)
        deduped.push({ id: pkg.id, version: pkg.version })
      }
      finalPackages = deduped
      rawManifest.packages = finalPackages
    }

    let finalSharedLibs: SsisScriptSharedLibraryRef[] = normalizeManifestSharedLibraries(rawManifest.sharedLibraries)
    if (input.sharedLibraries !== undefined) {
      const seenLibPaths = new Set<string>()
      const validatedLibs: SsisScriptSharedLibraryRef[] = []
      for (const lib of input.sharedLibraries) {
        const resolvedTarget = await resolveContainedPath(canonicalRoot, lib.path)
        const targetStat = await stat(resolvedTarget).catch(() => null)
        if (!targetStat) {
          throw new SsisPathViolationError(`Shared library '${lib.path}' does not exist inside the workspace.`)
        }
        const libDir = targetStat.isDirectory() ? resolvedTarget : dirname(resolvedTarget)
        if (pathsOverlap(libDir, scriptDir)) {
          throw new SsisPathViolationError(`Shared library '${lib.path}' overlaps the script directory and cannot be referenced.`)
        }
        const normalizedRel = relative(canonicalRoot, resolvedTarget).replace(/\\/g, '/')
        const key = normalizedRel.toLowerCase()
        if (seenLibPaths.has(key)) continue
        seenLibPaths.add(key)
        validatedLibs.push({
          path: normalizedRel,
          ...(lib.targetFramework ? { targetFramework: lib.targetFramework } : {})
        })
      }
      finalSharedLibs = validatedLibs
      rawManifest.sharedLibraries = finalSharedLibs
    }

    await writeUtf8Atomic(manifestPath, JSON.stringify(rawManifest, null, 2) + '\n')

    let reloadedSession: SsisScriptEditorSession | undefined
    if (openSession) {
      await this.closeSession({ sessionId: openSession.sessionId })
      reloadedSession = await this.openScript({
        projectId: openSession.projectId,
        sourcePath: openSession.sourcePath,
        scriptName: openSession.scriptName,
        packageName: openSession.packageName || undefined,
        ...(openSession.packageId ? { packageId: openSession.packageId } : {}),
        ...(openSession.targetId ? { targetId: openSession.targetId } : {}),
        kind: openSession.kind
      })
    }

    return {
      sourcePath: normalizedSourcePath,
      packages: finalPackages,
      sharedLibraries: finalSharedLibs,
      ...(reloadedSession ? { reloadedSession } : {})
    }
  }

  /**
   * Creates a new C# source file inside the active script session's folder with strict single-segment,
   * reserved-name, generated-file, duplicate, and file-count validation, then reloads the Roslyn session.
   */
  async createScriptFile(rawInput: SsisScriptCreateFileInput): Promise<SsisScriptCreateFileResult> {
    const input = ssisScriptCreateFileSchema.parse(rawInput)
    const session = this.requireSession(input.sessionId)
    const fileName = input.fileName

    if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..') || basename(fileName) !== fileName) {
      throw new SsisPathViolationError(`File name '${fileName}' must be a single path segment.`)
    }
    const lower = fileName.toLowerCase()
    if (lower.endsWith('.g.cs') || lower === 'bufferwrapper.cs' || lower === 'componentwrapper.cs') {
      throw new SsisPathViolationError(`File name '${fileName}' is reserved for generated wrapper files.`)
    }
    const firstDot = fileName.indexOf('.')
    const reservedStem = (firstDot >= 0 ? fileName.slice(0, firstDot) : fileName).toLowerCase()
    if (scriptFileReservedNames.has(reservedStem)) {
      throw new SsisPathViolationError(`File name '${fileName}' uses a reserved Windows device name.`)
    }

    const scriptDir = await resolveContainedPath(session.canonicalRoot, session.sourcePath)
    for (const key of session.files.keys()) {
      if (key === fileKey('primary', fileName)) {
        throw new Error(`A file named '${fileName}' already exists in this script.`)
      }
    }
    const existingEntries = await readdir(scriptDir)
    if (existingEntries.some(entry => entry.toLowerCase() === lower)) {
      throw new Error(`A file named '${fileName}' already exists in this script folder.`)
    }

    const currentCSharpCount = [...session.files.values()].filter(f => f.language === 'csharp').length
    if (currentCSharpCount + 1 > scriptLangLimits.maxFilesPerSession) {
      throw new Error(`Script exceeds maximum of ${scriptLangLimits.maxFilesPerSession} source files.`)
    }

    const targetRel = relative(session.canonicalRoot, join(scriptDir, fileName))
    const targetPath = await resolveContainedPath(session.canonicalRoot, targetRel)
    if (!isStrictlyInside(scriptDir, targetPath)) {
      throw new SsisPathViolationError(`Target file '${fileName}' escapes the script directory.`)
    }

    const rawStem = fileName.slice(0, -3).replace(/[^A-Za-z0-9_]/g, '_')
    const className = /^[A-Za-z_]/.test(rawStem) ? rawStem : `_${rawStem || 'ScriptHelper'}`
    const starterContent = `using System;\n\npublic sealed class ${className}\n{\n}\n`
    await writeUtf8Atomic(targetPath, starterContent)

    await this.closeSession({ sessionId: session.sessionId })
    const reloaded = await this.openScript({
      projectId: session.projectId,
      sourcePath: session.sourcePath,
      scriptName: session.scriptName,
      packageName: session.packageName || undefined,
      ...(session.packageId ? { packageId: session.packageId } : {}),
      ...(session.targetId ? { targetId: session.targetId } : {}),
      kind: session.kind
    })

    return {
      createdRelativePath: fileName,
      session: reloaded
    }
  }

  /**
   * Bounded traversal inside `canonicalRoot` returning `.csproj` files (with DTD-prohibited `<TargetFramework>`
   * parsing) for the Shared C# Libraries `+ Lib` picker.
   */
  async listSolutionCSharpLibraries(rawInput: SsisScriptListCSharpLibrariesInput): Promise<SsisScriptListCSharpLibrariesResult> {
    const input = ssisScriptListCSharpLibrariesSchema.parse(rawInput)
    const handleId = input.projectId ?? input.packageId!
    const handle = this.deps.registry.get(handleId)
    if (!handle) {
      throw new SsisPathViolationError('Selected SSIS project or package handle is no longer registered.')
    }
    const canonicalRoot = await canonicalizeWorkspaceRoot(handle.canonicalRoot)

    const libraries: SsisSolutionCSharpLibraryView[] = []
    const visitedDirs = new Set<string>()
    let truncated = false

    const walk = async (currentDir: string, depth: number): Promise<void> => {
      if (depth > maxSolutionLibDepth) {
        truncated = true
        return
      }
      const dirKey = normalizeVisitedDirKey(currentDir)
      if (visitedDirs.has(dirKey)) return
      if (visitedDirs.size >= maxVisitedDirs) {
        truncated = true
        return
      }
      visitedDirs.add(dirKey)

      const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => [])
      entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
      for (const entry of entries) {
        if (libraries.length >= maxSolutionLibs || visitedDirs.size >= maxVisitedDirs) {
          truncated = true
          break
        }
        if (skippedSolutionLibFolders.has(entry.name.toLowerCase())) continue

        let child: Awaited<ReturnType<typeof resolveContainedChild>>
        try {
          child = await resolveContainedChild(canonicalRoot, currentDir, entry.name)
        } catch {
          // Skip symlinks or entries violating workspace containment without breaking the picker.
          continue
        }

        if (child.isDirectory) {
          await walk(child.canonicalPath, depth + 1)
        } else if (child.isFile && extname(entry.name).toLowerCase() === '.csproj') {
          let targetFramework: string | undefined
          let targetFrameworks: readonly string[] = []
          if (child.size <= maxCsprojBytes) {
            const rawXml = await readFile(child.canonicalPath, 'utf8').catch(() => null)
            if (rawXml) {
              try {
                const parsed = extractCsprojTargetFrameworks(rawXml)
                targetFramework = parsed.targetFramework
                targetFrameworks = parsed.targetFrameworks
              } catch {
                // Skip malformed or DTD-bearing .csproj metadata cleanly.
              }
            }
          }
          const relativePath = relative(canonicalRoot, child.canonicalPath).replace(/\\/g, '/')
          const directoryRelativePath = relative(canonicalRoot, dirname(child.canonicalPath)).replace(/\\/g, '/')
          libraries.push({
            name: basename(entry.name, extname(entry.name)),
            relativePath,
            directoryRelativePath,
            ...(targetFramework ? { targetFramework } : {}),
            ...(targetFrameworks.length > 0 ? { targetFrameworks } : {})
          })
        }
      }
    }

    await walk(canonicalRoot, 0)
    libraries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'))
    return { libraries, truncated }
  }

  /**
   * Trusted-Mode-only NuGet package verifier against `https://api.nuget.org/v3-flatcontainer/...`.
   * Enforces exact host allowlist, `redirect: 'error'`, 10s AbortController timeout, <= 1 MiB streaming cap,
   * and DTD-prohibited `.nuspec` TFM extraction.
   */
  async verifyNuGetPackage(rawInput: SsisScriptVerifyNuGetInput): Promise<SsisScriptVerifyNuGetResult> {
    const input = ssisScriptVerifyNuGetSchema.parse(rawInput)
    const handleId = input.projectId ?? input.ssisPackageId!
    const handle = this.deps.registry.get(handleId)
    if (!handle) {
      throw new SsisPathViolationError('Selected SSIS project or package handle is no longer registered.')
    }
    const canonicalRoot = await canonicalizeWorkspaceRoot(handle.canonicalRoot)
    const trusted = await this.deps.trust.isTrusted(canonicalRoot)
    if (!trusted) {
      return {
        ok: false,
        code: 'WORKSPACE_UNTRUSTED',
        packageId: input.packageId,
        version: input.version,
        exists: false,
        targetFrameworks: [],
        error: 'Verifying NuGet packages online requires Trusted Mode. Trust this workspace folder first, or add the package offline.'
      }
    }

    const idLower = input.packageId.toLowerCase()
    const verLower = input.version.toLowerCase()
    if (
      idLower === '.' || idLower === '..' || idLower.startsWith('.') || idLower.endsWith('.') || idLower.includes('..')
      || verLower === '.' || verLower === '..' || verLower.startsWith('.') || verLower.endsWith('.') || verLower.includes('..')
    ) {
      throw new SsisPathViolationError('NuGet package ID and version must not contain dot-segment traversal.')
    }

    const fetchFn = this.deps.fetchImpl ?? globalThis.fetch
    const timeoutMs = this.deps.nugetVerifyTimeoutMs ?? defaultNuGetVerifyTimeoutMs

    const fetchBounded = async (
      expectedPathname: string,
      accept: string
    ): Promise<
      | { readonly ok: true; readonly status: number; readonly text: string }
      | { readonly ok: false; readonly code: SsisNuGetVerifyCode; readonly error: string }
    > => {
      const url = assertNuGetFlatContainerUrl(`${nugetFlatContainerOrigin}${expectedPathname}`, expectedPathname)
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, timeoutMs)
      try {
        const res = await fetchFn(url.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: { Accept: accept }
        })
        if (res.redirected || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel?.().catch(() => {})
          return { ok: false, code: 'REDIRECT_REFUSED', error: 'Redirects are prohibited when verifying NuGet packages.' }
        }
        if (res.status === 404) {
          await res.body?.cancel?.().catch(() => {})
          return { ok: true, status: 404, text: '' }
        }
        if (res.status < 200 || res.status >= 300) {
          await res.body?.cancel?.().catch(() => {})
          return { ok: false, code: 'NETWORK_ERROR', error: `NuGet registry returned HTTP ${res.status}.` }
        }
        const read = await readBoundedResponseText(res, maxNuGetResponseBytes)
        if (!read.ok) {
          return { ok: false, code: 'RESPONSE_TOO_LARGE', error: 'NuGet registry response exceeded the 1 MiB safety limit.' }
        }
        return { ok: true, status: res.status, text: read.text }
      } catch (error) {
        if (controller.signal.aborted || isAbortFetchError(error)) {
          return { ok: false, code: 'TIMEOUT', error: `NuGet registry request timed out after ${timeoutMs} ms.` }
        }
        if (isRedirectFetchError(error)) {
          return { ok: false, code: 'REDIRECT_REFUSED', error: 'Redirects are prohibited when verifying NuGet packages.' }
        }
        return {
          ok: false,
          code: 'NETWORK_ERROR',
          error: error instanceof Error && error.message ? error.message : 'Could not reach api.nuget.org.'
        }
      } finally {
        clearTimeout(timer)
      }
    }

    const indexPath = `${nugetFlatContainerPrefix}${encodeURIComponent(idLower)}/index.json`
    const indexRes = await fetchBounded(indexPath, 'application/json')
    if (!indexRes.ok) {
      return {
        ok: false,
        code: indexRes.code,
        packageId: input.packageId,
        version: input.version,
        exists: false,
        targetFrameworks: [],
        error: indexRes.error
      }
    }
    if (indexRes.status === 404) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        packageId: input.packageId,
        version: input.version,
        exists: false,
        targetFrameworks: [],
        error: `Package '${input.packageId}' was not found on nuget.org.`
      }
    }

    let versions: string[]
    try {
      const parsed = JSON.parse(indexRes.text) as { versions?: unknown }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.versions)) {
        throw new Error('Missing versions array.')
      }
      versions = parsed.versions.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    } catch {
      return {
        ok: false,
        code: 'INVALID_RESPONSE',
        packageId: input.packageId,
        version: input.version,
        exists: false,
        targetFrameworks: [],
        error: 'NuGet registry returned an invalid index.json payload.'
      }
    }

    const stableVersions = versions.filter(v => !v.includes('-'))
    const latestStableVersion = stableVersions.length > 0 ? stableVersions[stableVersions.length - 1] : undefined
    const exists = versions.some(v => v.toLowerCase() === verLower)

    if (!exists) {
      return {
        ok: false,
        code: 'VERSION_NOT_FOUND',
        packageId: input.packageId,
        version: input.version,
        exists: false,
        ...(latestStableVersion ? { latestStableVersion } : {}),
        targetFrameworks: [],
        error: `Version '${input.version}' was not found for '${input.packageId}'.${latestStableVersion ? ` Latest stable: ${latestStableVersion}.` : ''}`
      }
    }

    const nuspecPath = `${nugetFlatContainerPrefix}${encodeURIComponent(idLower)}/${encodeURIComponent(verLower)}/${encodeURIComponent(idLower)}.nuspec`
    const nuspecRes = await fetchBounded(nuspecPath, 'application/xml, text/xml')
    if (!nuspecRes.ok) {
      if (nuspecRes.code === 'REDIRECT_REFUSED' || nuspecRes.code === 'RESPONSE_TOO_LARGE' || nuspecRes.code === 'TIMEOUT') {
        return {
          ok: false,
          code: nuspecRes.code,
          packageId: input.packageId,
          version: input.version,
          exists: true,
          ...(latestStableVersion ? { latestStableVersion } : {}),
          targetFrameworks: [],
          error: nuspecRes.error
        }
      }
      return {
        ok: true,
        packageId: input.packageId,
        version: input.version,
        exists: true,
        ...(latestStableVersion ? { latestStableVersion } : {}),
        targetFrameworks: [],
        warning: `Package version exists, but .nuspec metadata could not be read (${nuspecRes.error}).`
      }
    }

    let targetFrameworks: readonly string[] = []
    let warning: string | undefined
    if (nuspecRes.status === 200 && nuspecRes.text.trim()) {
      try {
        targetFrameworks = extractNuspecDependencyTfms(nuspecRes.text)
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid .nuspec XML.'
        if (/DTD|ENTITY/i.test(msg)) {
          return {
            ok: false,
            code: 'INVALID_RESPONSE',
            packageId: input.packageId,
            version: input.version,
            exists: true,
            ...(latestStableVersion ? { latestStableVersion } : {}),
            targetFrameworks: [],
            error: msg
          }
        }
        warning = `Package version exists, but .nuspec XML could not be parsed (${msg}).`
      }
    }

    const tierACompatible = targetFrameworks.length > 0 ? targetFrameworks.some(isTierACompatibleTfm) : undefined
    const tierBCompatible = targetFrameworks.length > 0 ? targetFrameworks.some(isTierBCompatibleTfm) : undefined

    return {
      ok: true,
      packageId: input.packageId,
      version: input.version,
      exists: true,
      ...(latestStableVersion ? { latestStableVersion } : {}),
      targetFrameworks,
      ...(tierACompatible !== undefined ? { tierACompatible } : {}),
      ...(tierBCompatible !== undefined ? { tierBCompatible } : {}),
      ...(warning ? { warning } : {})
    }
  }

  reset(): void {
    this.resetEpoch += 1
    this.projectEpochs.clear()
    const closing = [...this.sessions.values()]
    this.sessions.clear()
    const activeBuildIds = [...this.inFlightBuilds.keys()]
    this.inFlightBuilds.clear()
    this.cancelledBuildIds.clear()
    for (const buildId of activeBuildIds) {
      if (this.deps.buildRunner?.cancel) {
        void Promise.resolve(this.deps.buildRunner.cancel(buildId)).catch(() => {})
      }
    }
    for (const session of closing) {
      void this.deps.scriptLang.request('scriptLang.closeSession', { sessionId: session.sessionId }, { generation: session.generation }).catch(() => {})
    }
  }

  closeSessionsForProject(projectId: string): void {
    this.projectEpochs.set(projectId, (this.projectEpochs.get(projectId) ?? 0) + 1)
    for (const [buildId, build] of [...this.inFlightBuilds.entries()]) {
      if (build.projectId !== projectId) continue
      this.inFlightBuilds.delete(buildId)
      if (this.deps.buildRunner?.cancel) {
        void Promise.resolve(this.deps.buildRunner.cancel(buildId)).catch(() => {})
      }
    }
    for (const [sessionId, session] of [...this.sessions.entries()]) {
      if (session.projectId !== projectId) continue
      this.sessions.delete(sessionId)
      void this.deps.scriptLang.request('scriptLang.closeSession', { sessionId }, { generation: session.generation }).catch(() => {})
    }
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
  register('varia:ssis-studio-script-build-cancel', arg => host.cancelBuild(arg as SsisScriptBuildCancelInput), 'Could not cancel C# script build.')
  register('varia:ssis-studio-script-set-tier', arg => host.setScriptTier(arg as SsisScriptSetTierInput), 'Could not switch script execution tier.')
  register('varia:ssis-studio-script-update-refs', arg => host.updateScriptManifestReferences(arg as SsisScriptUpdateManifestRefsInput), 'Could not update script manifest references.')
  register('varia:ssis-studio-script-create-file', arg => host.createScriptFile(arg as SsisScriptCreateFileInput), 'Could not create C# script file.')
  register('varia:ssis-studio-script-list-libs', arg => host.listSolutionCSharpLibraries(arg as SsisScriptListCSharpLibrariesInput), 'Could not list solution C# libraries.')
  register('varia:ssis-studio-script-verify-nuget', arg => host.verifyNuGetPackage(arg as SsisScriptVerifyNuGetInput), 'Could not verify NuGet package.')
}
