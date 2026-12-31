// Shared renderer <-> main contracts & strict zod schemas for the SSIS Studio Monaco C# Script Editor.
import { z } from 'zod'
import { scriptLangLimits, type ScriptLangCompletionItem, type ScriptLangDiagnosticItem, type ScriptLangState } from '../ssis-lang-host/methods'
import type { SsisTargetServerVersion } from './contracts'
import {
  ssisNuGetPackageIdSchema,
  ssisNuGetPackageVersionSchema,
  ssisScriptBuildLimits,
  ssisScriptNuGetPackageRefSchema,
  ssisScriptSharedLibraryRefSchema,
  type SsisProxyDeliveryMode,
  type SsisRuntimeDeploymentMode,
  type SsisScriptBuildDiagnostic,
  type SsisScriptBuildWarning,
  type SsisScriptContract,
  type SsisScriptKind,
  type SsisScriptNuGetPackageRef,
  type SsisScriptSharedLibraryRef,
  type SsisScriptTier,
  type SsisSharedScriptUsage
} from './scripts.ts'

export interface SsisScriptEditorFile {
  readonly projectId: string
  readonly projectName: string
  readonly isSharedLibrary: boolean
  readonly relativePath: string
  readonly displayPath: string
  readonly content: string
  readonly readOnly: boolean
  readonly language: 'csharp' | 'json'
}

export interface SsisScriptSharedLibraryView {
  readonly projectId: string
  readonly name: string
  readonly rootRelativePath: string
  readonly fileCount: number
  readonly manifestPath?: string
  readonly targetFramework?: string
}

export interface SsisScriptEditorSession {
  readonly sessionId: string
  readonly projectId: string
  readonly packageName: string
  readonly scriptName: string
  readonly kind: SsisScriptKind
  readonly tier: SsisScriptTier
  readonly proxyDeliveryMode?: SsisProxyDeliveryMode
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
  readonly targetFramework?: string
  readonly batchSize?: number
  readonly targetServerVersion: SsisTargetServerVersion
  readonly sourcePath: string
  readonly trusted: boolean
  readonly version: number
  readonly files: readonly SsisScriptEditorFile[]
  readonly packages?: readonly SsisScriptNuGetPackageRef[]
  readonly sharedLibraries: readonly SsisScriptSharedLibraryView[]
  readonly referenceCount: number
  readonly referenceNames: readonly string[]
  readonly isLinked?: boolean
  readonly packageId?: string
  readonly targetId?: string
  readonly sharedUsageSummary?: string
  readonly sharedUsages?: readonly SsisSharedScriptUsage[]
  readonly contract?: SsisScriptContract
}

export interface SsisScriptUpdateManifestRefsResult {
  readonly sourcePath: string
  readonly packages: readonly SsisScriptNuGetPackageRef[]
  readonly sharedLibraries: readonly SsisScriptSharedLibraryRef[]
  readonly reloadedSession?: SsisScriptEditorSession
}

export interface SsisScriptCreateFileResult {
  readonly createdRelativePath: string
  readonly session: SsisScriptEditorSession
}

export interface SsisSolutionCSharpLibraryView {
  readonly name: string
  readonly relativePath: string
  readonly directoryRelativePath: string
  readonly targetFramework?: string
  readonly targetFrameworks?: readonly string[]
}

export interface SsisScriptListCSharpLibrariesResult {
  readonly libraries: readonly SsisSolutionCSharpLibraryView[]
  readonly truncated: boolean
}

export type SsisNuGetVerifyCode =
  | 'WORKSPACE_UNTRUSTED'
  | 'NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'REDIRECT_REFUSED'
  | 'INVALID_RESPONSE'

export interface SsisScriptVerifyNuGetResult {
  readonly ok: boolean
  readonly code?: SsisNuGetVerifyCode
  readonly packageId: string
  readonly version: string
  readonly exists: boolean
  readonly latestStableVersion?: string
  readonly targetFrameworks: readonly string[]
  readonly tierACompatible?: boolean
  readonly tierBCompatible?: boolean
  readonly warning?: string
  readonly error?: string
}

export interface SsisScriptDiagnosticsResult {
  readonly sessionId: string
  readonly version: number
  readonly items: readonly ScriptLangDiagnosticItem[]
  readonly truncated: boolean
}

export interface SsisScriptCompleteResult {
  readonly sessionId: string
  readonly version: number
  readonly items: readonly ScriptLangCompletionItem[]
  readonly isIncomplete: boolean
}

export interface SsisScriptHoverResult {
  readonly sessionId: string
  readonly version: number
  readonly found: boolean
  readonly signature?: string
  readonly symbolKind?: string
  readonly containingSymbol?: string
  readonly documentation?: string
  readonly startLine: number
  readonly startColumn: number
  readonly endLine: number
  readonly endColumn: number
}

export interface SsisScriptDefinitionResult {
  readonly sessionId: string
  readonly version: number
  readonly found: boolean
  readonly projectId?: string
  readonly relativePath?: string
  readonly symbolName?: string
  readonly startLine: number
  readonly startColumn: number
  readonly endLine: number
  readonly endColumn: number
}

export interface SsisScriptTierABuildOutcome {
  readonly ok: boolean
  readonly buildId: string
  readonly code?: 'WORKSPACE_UNTRUSTED' | 'BUILD_FAILED' | 'BUILD_CANCELLED' | 'BUILD_TIMEOUT' | 'BUILD_SPAWN_ERROR' | 'STAGE_FAILED'
  readonly error?: string
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly outputTruncated: boolean
  readonly diagnostics: readonly SsisScriptBuildDiagnostic[]
  readonly warnings: readonly SsisScriptBuildWarning[]
  readonly assemblyName?: string
  readonly assemblyByteLength?: number
  readonly embeddedDependencies?: readonly string[]
  readonly missingReferences?: readonly string[]
  readonly referenceNote?: string
  readonly tier?: SsisScriptTier
  readonly workerSha256Hex?: string
  readonly deliveryMode?: SsisProxyDeliveryMode
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
  readonly shimCompiled?: boolean
  readonly companionFileCount?: number
}

export type { ScriptLangCompletionItem, ScriptLangDiagnosticItem, ScriptLangState }

const safeIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/)
const safeRelPathSchema = z.string().min(1).max(scriptLangLimits.maxRelativePathChars)

export const ssisScriptOpenSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  sourcePath: safeRelPathSchema,
  scriptName: z.string().min(1).max(128).optional(),
  packageName: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128).optional(),
  targetId: z.string().min(1).max(260).optional(),
  kind: z.enum(['scriptTask', 'scriptComponent']).optional()
}).strict().refine(
  v => Boolean(v.projectId || v.packageId),
  'Either projectId or packageId must be provided.'
)
export type SsisScriptOpenInput = z.infer<typeof ssisScriptOpenSchema>

export const ssisScriptUpdateSchema = z.object({
  sessionId: safeIdSchema,
  projectId: safeIdSchema,
  relativePath: safeRelPathSchema,
  content: z.string().max(scriptLangLimits.maxFileChars)
}).strict()
export type SsisScriptUpdateInput = z.infer<typeof ssisScriptUpdateSchema>

export const ssisScriptSaveFileSchema = z.object({
  sessionId: safeIdSchema,
  projectId: safeIdSchema,
  relativePath: safeRelPathSchema,
  content: z.string().max(scriptLangLimits.maxFileChars)
}).strict()
export type SsisScriptSaveFileInput = z.infer<typeof ssisScriptSaveFileSchema>

export const ssisScriptDiagnosticsSchema = z.object({
  sessionId: safeIdSchema,
  projectId: safeIdSchema.optional(),
  relativePath: safeRelPathSchema.optional()
}).strict()
export type SsisScriptDiagnosticsInput = z.infer<typeof ssisScriptDiagnosticsSchema>

export const ssisScriptPositionSchema = z.object({
  sessionId: safeIdSchema,
  projectId: safeIdSchema,
  relativePath: safeRelPathSchema,
  line: z.number().int().min(1).max(1_000_000),
  column: z.number().int().min(1).max(1_000_000),
  triggerCharacter: z.string().max(4).optional()
}).strict()
export type SsisScriptPositionInput = z.infer<typeof ssisScriptPositionSchema>

export const ssisScriptCloseSchema = z.object({
  sessionId: safeIdSchema
}).strict()
export type SsisScriptCloseInput = z.infer<typeof ssisScriptCloseSchema>

export const ssisScriptBuildTierASchema = z.object({
  sessionId: safeIdSchema,
  buildId: z.uuid().optional()
}).strict()
export type SsisScriptBuildTierAInput = z.infer<typeof ssisScriptBuildTierASchema>

export const ssisScriptBuildTierBSchema = z.object({
  sessionId: safeIdSchema,
  buildId: z.uuid().optional(),
  proxyDeliveryMode: z.enum(['proxyPath', 'verifiedCache']).optional(),
  runtimeDeployment: z.enum(['frameworkDependent', 'selfContained']).optional()
}).strict()
export type SsisScriptBuildTierBInput = z.infer<typeof ssisScriptBuildTierBSchema>

export const ssisScriptBuildCancelSchema = z.object({
  buildId: z.uuid()
}).strict()
export type SsisScriptBuildCancelInput = z.infer<typeof ssisScriptBuildCancelSchema>

export const ssisScriptSetTierSchema = z.object({
  sessionId: safeIdSchema,
  tier: z.enum(['tierA', 'tierB']),
  proxyDeliveryMode: z.enum(['proxyPath', 'verifiedCache']).optional(),
  runtimeDeployment: z.enum(['frameworkDependent', 'selfContained']).optional()
}).strict()
export type SsisScriptSetTierInput = z.infer<typeof ssisScriptSetTierSchema>

export const ssisScriptUpdateManifestRefsSchema = z.object({
  sessionId: safeIdSchema.optional(),
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128).optional(),
  sourcePath: safeRelPathSchema.optional(),
  packages: z.array(ssisScriptNuGetPackageRefSchema).max(ssisScriptBuildLimits.maxPackageReferences).optional(),
  sharedLibraries: z.array(ssisScriptSharedLibraryRefSchema).max(ssisScriptBuildLimits.maxSharedLibraries).optional()
}).strict().refine(
  v => Boolean(v.sessionId || ((v.projectId || v.packageId) && v.sourcePath)),
  'Either sessionId or (projectId/packageId and sourcePath) must be provided.'
).refine(
  v => v.packages !== undefined || v.sharedLibraries !== undefined,
  'At least one of packages or sharedLibraries must be provided.'
)
export type SsisScriptUpdateManifestRefsInput = z.infer<typeof ssisScriptUpdateManifestRefsSchema>

export const ssisScriptCreateFileSchema = z.object({
  sessionId: safeIdSchema,
  fileName: z.string().min(4).max(64).regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,60}\.cs$/)
}).strict()
export type SsisScriptCreateFileInput = z.infer<typeof ssisScriptCreateFileSchema>

export const ssisScriptListCSharpLibrariesSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128).optional()
}).strict().refine(
  v => Boolean(v.projectId || v.packageId),
  'Either projectId or packageId must be provided.'
)
export type SsisScriptListCSharpLibrariesInput = z.infer<typeof ssisScriptListCSharpLibrariesSchema>

export const ssisScriptVerifyNuGetSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  ssisPackageId: z.string().min(1).max(128).optional(),
  packageId: ssisNuGetPackageIdSchema,
  version: ssisNuGetPackageVersionSchema
}).strict().refine(
  v => Boolean(v.projectId || v.ssisPackageId),
  'Either projectId or ssisPackageId must be provided.'
)
export type SsisScriptVerifyNuGetInput = z.infer<typeof ssisScriptVerifyNuGetSchema>
