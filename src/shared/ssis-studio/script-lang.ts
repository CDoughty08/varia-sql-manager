// Shared renderer <-> main contracts & strict zod schemas for the SSIS Studio Monaco C# Script Editor.
import { z } from 'zod'
import { scriptLangLimits, type ScriptLangCompletionItem, type ScriptLangDiagnosticItem, type ScriptLangState } from '../ssis-lang-host/methods'
import type { SsisTargetServerVersion } from './contracts'
import type {
  SsisProxyDeliveryMode,
  SsisRuntimeDeploymentMode,
  SsisScriptBuildDiagnostic,
  SsisScriptBuildWarning,
  SsisScriptContract,
  SsisScriptKind,
  SsisScriptTier,
  SsisSharedScriptUsage
} from './scripts'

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
  projectId: z.string().min(1).max(128),
  sourcePath: safeRelPathSchema,
  scriptName: z.string().min(1).max(128).optional(),
  packageName: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128).optional(),
  targetId: z.string().min(1).max(260).optional(),
  kind: z.enum(['scriptTask', 'scriptComponent']).optional()
}).strict()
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
