// Shared contracts & validation schemas for SSIS Studio externalized scripts and Main-process Tier A builds.
// Erasable TypeScript where imported by Node scripts.
import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import {
  formatDotNetTfmLabel,
  variaScriptSdkDisplayName,
  variaScriptSdkTargetFramework,
  variaTierATargetFramework
} from '../backend-tfm.ts'
import { ssisStudioLimits, ssisTargetVersions, type SsisTargetServerVersion } from './contracts.ts'

export const defaultTierBTargetFramework = variaScriptSdkTargetFramework
export const defaultTierATargetFramework = variaTierATargetFramework
export const defaultTierBDisplayName = variaScriptSdkDisplayName
export { formatDotNetTfmLabel }

export const ssisScriptKinds = ['scriptTask', 'scriptComponent'] as const
export type SsisScriptKind = typeof ssisScriptKinds[number]

export const ssisScriptTiers = ['tierA', 'tierB'] as const
export type SsisScriptTier = typeof ssisScriptTiers[number]

export const ssisProxyDeliveryModes = ['proxyPath', 'verifiedCache'] as const
export type SsisProxyDeliveryMode = typeof ssisProxyDeliveryModes[number]

export const ssisRuntimeDeploymentModes = ['frameworkDependent', 'selfContained'] as const
export type SsisRuntimeDeploymentMode = typeof ssisRuntimeDeploymentModes[number]

export const ssisScriptLanguages = ['CSharp', 'VisualBasic'] as const
export type SsisScriptLanguage = typeof ssisScriptLanguages[number]

export const ssisScriptComponentRoles = ['Source', 'Transform', 'Destination'] as const
export type SsisScriptComponentRole = typeof ssisScriptComponentRoles[number]

export interface SsisScriptNuGetPackageRef {
  readonly id: string
  readonly version: string
}

export interface SsisScriptSharedLibraryRef {
  readonly path: string
  readonly targetFramework?: string
}

export const ssisScriptBuildLimits = {
  maxBuildTimeoutMs: 600_000,
  defaultBuildTimeoutMs: 120_000,
  maxOutputBytes: 256 * 1024,
  maxDiagnostics: 256,
  maxNuGetSources: 16,
  maxSharedLibraries: 32,
  maxPackageReferences: 128,
  maxVariables: 512
} as const

export interface SsisPackageScriptView {
  readonly kind: SsisScriptKind
  readonly targetId: string
  readonly displayName: string
  readonly vstaProjectName: string
  readonly language: string
  readonly sourcePath: string
  readonly externalized: boolean
  readonly hasBinary: boolean
  readonly dataFlowRefId?: string
  readonly readOnlyVariables: readonly string[]
  readonly readWriteVariables: readonly string[]
  readonly tier: SsisScriptTier
  readonly sharedLibraries: readonly string[]
  readonly isLinked?: boolean
  readonly variableBindings?: Readonly<Record<string, string>>
  readonly inputColumnBindings?: Readonly<Record<string, string>>
  readonly outputColumnBindings?: Readonly<Record<string, string>>
  readonly bindingHash?: string
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
  readonly proxyDeliveryMode?: SsisProxyDeliveryMode
  readonly targetServerVersion?: SsisTargetServerVersion | null
}

export interface SsisScriptContractSlot {
  readonly name: string
  readonly clrType: string
  readonly required: boolean
  readonly description?: string | null
  readonly defaultValue?: string | null
}

export interface SsisScriptContractColumnSlot {
  readonly name: string
  readonly clrType: string
  readonly required: boolean
  readonly readWrite: boolean
  readonly description?: string | null
}

export interface SsisScriptContract {
  readonly inputs: readonly SsisScriptContractSlot[]
  readonly outputs: readonly SsisScriptContractSlot[]
  readonly inputColumns: readonly SsisScriptContractColumnSlot[]
  readonly outputColumns: readonly SsisScriptContractColumnSlot[]
}

export interface SsisScriptContractDiagnostic {
  readonly code: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly slotName: string
  readonly message: string
  readonly sourceFile?: string | null
  readonly line: number
}

export interface SsisSharedScriptUsage {
  readonly projectId: string
  readonly projectName: string
  readonly packageName: string
  readonly packageRelativePath: string
  readonly targetId: string
  readonly targetName: string
  readonly vstaProjectName: string
  readonly kind: SsisScriptKind
  readonly isLinked: boolean
  readonly variableBindings: Readonly<Record<string, string>>
  readonly inputColumnBindings: Readonly<Record<string, string>>
  readonly outputColumnBindings: Readonly<Record<string, string>>
}

export interface SsisSharedScriptIndexEntry {
  readonly name: string
  readonly sourcePath: string
  readonly kind: SsisScriptKind
  readonly tier: SsisScriptTier
  readonly manifestIsShared: boolean
  readonly packageCount: number
  readonly projectCount: number
  readonly usageSummary: string
  readonly contract: SsisScriptContract
  readonly usages: readonly SsisSharedScriptUsage[]
}

export interface SsisSharedScriptIndexResult {
  readonly sharedScripts: readonly SsisSharedScriptIndexEntry[]
  readonly totalUsages: number
  readonly truncated: boolean
}

export interface SsisScriptScanContractView {
  readonly isShared: boolean
  readonly kind: SsisScriptKind
  readonly tier: SsisScriptTier
  readonly declaringNamespace?: string | null
  readonly declaringClassName?: string | null
  readonly contract: SsisScriptContract
  readonly variableBindings: Readonly<Record<string, string>>
  readonly inputColumnBindings: Readonly<Record<string, string>>
  readonly outputColumnBindings: Readonly<Record<string, string>>
  readonly availableVariables: readonly string[]
  readonly availableInputColumns: readonly string[]
  readonly availableOutputColumns: readonly string[]
  readonly diagnostics: readonly SsisScriptContractDiagnostic[]
  readonly bindingHash: string
}

export interface SsisScriptUpdateBindingsView {
  readonly targetId: string
  readonly sourcePath: string
  readonly isLinked: boolean
  readonly variableBindings: Readonly<Record<string, string>>
  readonly inputColumnBindings: Readonly<Record<string, string>>
  readonly outputColumnBindings: Readonly<Record<string, string>>
  readonly bindingHash: string
  readonly diagnostics: readonly SsisScriptContractDiagnostic[]
}

export interface SsisScriptDetachView {
  readonly newSourcePath: string
  readonly previousSourcePath: string
  readonly newVstaProjectName: string
  readonly copiedFiles: readonly string[]
}

export interface SsisScriptInspectTargetView {
  readonly kind: SsisScriptKind
  readonly targetId: string
  readonly displayName: string
  readonly vstaProjectName: string
  readonly language: string
  readonly entryPoint: string
  readonly sourcePath: string
  readonly externalized: boolean
  readonly hasBinary: boolean
  readonly isLinked: boolean
  readonly tier: SsisScriptTier
  readonly targetFramework?: string | null
  readonly proxyDeliveryMode?: SsisProxyDeliveryMode | null
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode | null
  readonly batchSize?: number | null
  readonly readOnlyVariables: readonly string[]
  readonly readWriteVariables: readonly string[]
  readonly packages: readonly SsisScriptNuGetPackageRef[]
  readonly sharedLibraries: readonly SsisScriptSharedLibraryRef[]
  readonly initialized: boolean
  readonly dataFlowRefId?: string | null
  readonly role?: SsisScriptComponentRole | null
}

export interface SsisScriptEnsureExternalizedView {
  readonly sourcePath: string
  readonly vstaProjectName: string
  readonly created: boolean
  readonly extracted: boolean
  readonly writtenFiles: readonly string[]
  readonly strippedSourceBinary: boolean
  readonly tier: SsisScriptTier
  readonly kind: SsisScriptKind
  readonly isLinked: boolean
}

export interface SsisScriptUpdateConfigView {
  readonly targetId: string
  readonly vstaProjectName: string
  readonly language: string
  readonly entryPoint: string
  readonly readOnlyVariables: readonly string[]
  readonly readWriteVariables: readonly string[]
  readonly syncedManifest: boolean
  readonly syncedWrappers: boolean
}

export interface SsisScriptSyncWrappersView {
  readonly sourcePath: string
  readonly writtenFiles: readonly string[]
}

export interface SsisScriptLinkSharedView {
  readonly targetId: string
  readonly vstaProjectName: string
  readonly sourcePath: string
  readonly tier: SsisScriptTier
  readonly isLinked: boolean
}

export interface SsisScriptPromoteToSharedView {
  readonly targetId: string
  readonly vstaProjectName: string
  readonly newSourcePath: string
  readonly previousSourcePath: string
  readonly copiedFiles: readonly string[]
  readonly removedLocalFolder: boolean
  readonly tier: SsisScriptTier
}

export interface SsisScriptBuildWarning {
  readonly code: string
  readonly kind: 'native' | 'mixedMode' | string
  readonly assemblyName: string
  readonly relativePath: string
  readonly message: string
}

export interface SsisScriptBuildDiagnostic {
  readonly severity: 'error' | 'warning'
  readonly code?: string
  readonly file?: string
  readonly line?: number
  readonly column?: number
  readonly message: string
}

export interface SsisSharedLibraryStagedInfo {
  readonly sourceRelativePath: string
  readonly assemblyName: string
  readonly targetFramework: string
  readonly sourceFileCount: number
}

export interface SsisRefAssemblyInfo {
  readonly assemblyName: string
  /** Main-only discovery result for the language host. Never part of a renderer session. */
  readonly filePath: string
  readonly version: string
  readonly publicKeyToken: string
  readonly sourceKind: string
  readonly metadataOnly: boolean
}

export interface SsisScriptBuildResult {
  readonly ok: boolean
  readonly buildId: string
  readonly code?: 'WORKSPACE_UNTRUSTED' | 'BUILD_FAILED' | 'BUILD_CANCELLED' | 'BUILD_TIMEOUT' | 'BUILD_SPAWN_ERROR'
  readonly error?: string
  readonly exitCode?: number | null
  readonly timedOut?: boolean
  readonly cancelled?: boolean
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly outputTruncated: boolean
  readonly diagnostics: readonly SsisScriptBuildDiagnostic[]
}

// ============================================================================
// Main-only Varia.Backend RPC shapes for SSIS Scripts (dedicated ssisStudio lane)
// ============================================================================

export interface SsisStudioScriptMainMethods {
  'ssisStudio.scripts.inspect': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly allowUserKeyForLocalHost?: boolean
    }
    result: {
      readonly packageName: string
      readonly scripts: readonly SsisPackageScriptView[]
      readonly fileSha256?: string | null
      /** Direct Execute Package project references. Unknown/dynamic targets require the whole project. */
      readonly projectCalls?: readonly string[] | null
    }
  }
  'ssisStudio.scripts.extract': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly sourcePath?: string
      readonly stripSourceBinaries?: boolean
      readonly writeUpdatedPackage?: boolean
      readonly cleanGitMode?: boolean
      readonly confirmedPasswordRemoval?: string
    }
    result: {
      readonly sourcePath: string
      readonly vstaProjectName: string
      readonly writtenFiles: readonly string[]
      readonly strippedSourceBinary: boolean
    }
  }
  'ssisStudio.scripts.stageTierA': {
    params: {
      readonly allowInstalledFallback?: boolean
      readonly rootPath: string
      readonly stagingRoot: string
      readonly sourcePath: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly packagePath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly allowUserKeyForLocalHost?: boolean
      readonly targetId?: string
      readonly configuredRefDir?: string
      readonly localRefCacheRoot?: string
      readonly nuGetPackageSources?: readonly string[]
      readonly preCachedILRepackExePath?: string
      readonly vstaProjectNameOverride?: string
      readonly targetServerVersionOverride?: SsisTargetServerVersion
    }
    result: {
      readonly stagingDir: string
      readonly projectFilePath: string
      readonly nuGetConfigPath: string
      readonly outputDir: string
      readonly vstaProjectName: string
      readonly targetBand: string
      readonly referenceSourceKind: string
      readonly missingReferences: readonly string[]
      readonly sharedLibraries: readonly SsisSharedLibraryStagedInfo[]
      readonly usesILRepack: boolean
      readonly warnings: readonly string[]
    }
  }
  'ssisStudio.scripts.finalizeTierA': {
    params: {
      readonly rootPath: string
      readonly stagingRoot: string
      readonly outputDir: string
      readonly sourcePath: string
      readonly vstaProjectName: string
      readonly packagePath?: string
      readonly outputPackagePath?: string
      readonly targetId?: string
      readonly cleanGitMode?: boolean
      readonly confirmedPasswordRemoval?: string
    }
    result: {
      readonly assemblyName: string
      readonly assemblyByteLength: number
      readonly embeddedDependencies: readonly string[]
      readonly warnings: readonly SsisScriptBuildWarning[]
      readonly injected: boolean
      readonly writtenPackagePath?: string
    }
  }
  'ssisStudio.scripts.stageTierB': {
    params: {
      readonly rootPath: string
      readonly stagingRoot: string
      readonly sourcePath: string
      readonly bundledSdkDir: string
      readonly allowInstalledFallback?: boolean
      readonly bundleWorker?: boolean
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly packagePath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly allowUserKeyForLocalHost?: boolean
      readonly targetId?: string
      readonly configuredRefDir?: string
      readonly localRefCacheRoot?: string
      readonly nuGetPackageSources?: readonly string[]
      readonly targetFramework?: string
      readonly proxyDeliveryMode?: SsisProxyDeliveryMode
      readonly batchSize?: number
      readonly runtimeDeployment?: SsisRuntimeDeploymentMode
      readonly vstaProjectNameOverride?: string
      readonly targetServerVersionOverride?: SsisTargetServerVersion
    }
    result: {
      readonly stagingDir: string
      readonly workerProjectFilePath: string
      readonly shimProjectFilePath: string
      readonly nuGetConfigPath: string
      readonly workerOutputDir: string
      readonly shimOutputDir: string
      readonly vstaProjectName: string
      readonly workerTargetFramework: string
      readonly deliveryMode: SsisProxyDeliveryMode
      readonly batchSize: number
      readonly targetBand: string
      readonly referenceSourceKind: string
      readonly missingReferences: readonly string[]
      readonly sharedLibraries: readonly SsisSharedLibraryStagedInfo[]
      readonly warnings: readonly string[]
      readonly runtimeDeployment?: SsisRuntimeDeploymentMode
    }
  }
  'ssisStudio.scripts.finalizeTierB': {
    params: {
      readonly stagingRoot: string
      readonly workerOutputDir: string
      readonly vstaProjectName: string
      readonly shimOutputDir?: string
      readonly runtimeDeployment?: SsisRuntimeDeploymentMode
    }
    result: {
      readonly workerAssemblyName: string
      readonly workerAssemblyByteLength: number
      readonly workerSha256Hex: string
      readonly companionFileCount: number
      readonly shimCompiled: boolean
      readonly shimAssemblyByteLength: number
      readonly warnings: readonly SsisScriptBuildWarning[]
      readonly runtimeDeployment?: SsisRuntimeDeploymentMode
    }
  }
  'ssisStudio.scripts.discoverRefs': {
    params: {
      readonly allowInstalledFallback?: boolean
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly configuredRefDir?: string
      readonly localRefCacheRoot?: string
      readonly extractToCache?: boolean
    }
    result: {
      readonly targetBand: string
      readonly sourceKind: string
      readonly complete: boolean
      readonly resolved: readonly SsisRefAssemblyInfo[]
      readonly missing: readonly string[]
    }
  }
  'ssisStudio.scripts.indexShared': {
    params: {
      readonly rootPath: string
      readonly projects?: readonly {
        readonly projectId: string
        readonly projectName: string
        readonly projectDirectoryPath: string
      }[]
    }
    result: SsisSharedScriptIndexResult
  }
  'ssisStudio.scripts.scanContract': {
    params: {
      readonly rootPath: string
      readonly sourcePath: string
      readonly packagePath?: string
      readonly targetId?: string
    }
    result: SsisScriptScanContractView
  }
  'ssisStudio.scripts.updateBindings': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly variableBindings?: Readonly<Record<string, string>>
      readonly inputColumnBindings?: Readonly<Record<string, string>>
      readonly outputColumnBindings?: Readonly<Record<string, string>>
      readonly isLinked?: boolean
      readonly sourcePath?: string
    }
    result: SsisScriptUpdateBindingsView
  }
  'ssisStudio.scripts.detach': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly writeUpdatedPackage?: boolean
      readonly cleanGitMode?: boolean
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisScriptDetachView
  }
  'ssisStudio.scripts.inspectTarget': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: SsisScriptInspectTargetView
  }
  'ssisStudio.scripts.ensureExternalized': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly tier?: SsisScriptTier
      readonly role?: SsisScriptComponentRole
      readonly initialPackages?: readonly SsisScriptNuGetPackageRef[]
      readonly initialSharedLibraries?: readonly SsisScriptSharedLibraryRef[]
      readonly stripSourceBinaries?: boolean
      readonly cleanGitMode?: boolean
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisScriptEnsureExternalizedView
  }
  'ssisStudio.scripts.updateConfig': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly language?: SsisScriptLanguage
      readonly entryPoint?: string
      readonly readOnlyVariables?: readonly string[]
      readonly readWriteVariables?: readonly string[]
      readonly cleanGitMode?: boolean
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisScriptUpdateConfigView
  }
  'ssisStudio.scripts.syncWrappers': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: SsisScriptSyncWrappersView
  }
  'ssisStudio.scripts.linkShared': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly sharedSourcePath: string
      readonly cleanGitMode?: boolean
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisScriptLinkSharedView
  }
  'ssisStudio.scripts.promoteToShared': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly targetId: string
      readonly sharedName: string
      readonly removeLocalFolder?: boolean
      readonly cleanGitMode?: boolean
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisScriptPromoteToSharedView
  }
}

export const ssisScriptBuildRequestSchema = z.object({
  buildId: z.uuid(),
  projectId: z.string().min(1).max(128).optional(),
  workspaceRoot: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  stagingDir: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  projectFilePath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  nuGetConfigPath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  timeoutMs: z.number().int().min(100).max(ssisScriptBuildLimits.maxBuildTimeoutMs).optional(),
  skipRestore: z.boolean().optional(),
  allowCustomTargets: z.boolean().optional(),
  targetServerVersion: z.enum(ssisTargetVersions).optional()
}).strict()

export type SsisScriptBuildRequest = z.infer<typeof ssisScriptBuildRequestSchema>

export const ssisScriptTierBBuildRequestSchema = z.object({
  buildId: z.uuid(),
  projectId: z.string().min(1).max(128).optional(),
  workspaceRoot: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  stagingDir: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  workerProjectFilePath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  shimProjectFilePath: z.string().min(1).max(ssisStudioLimits.maxPathChars).optional(),
  nuGetConfigPath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  timeoutMs: z.number().int().min(100).max(ssisScriptBuildLimits.maxBuildTimeoutMs).optional(),
  skipRestore: z.boolean().optional(),
  allowCustomTargets: z.boolean().optional(),
  buildShim: z.boolean().optional(),
  runtimeDeployment: z.enum(ssisRuntimeDeploymentModes).optional(),
  targetServerVersion: z.enum(ssisTargetVersions).optional()
}).strict()

export type SsisScriptTierBBuildRequest = z.infer<typeof ssisScriptTierBBuildRequestSchema>

const bindingRecordSchema = boundedRecord(z.record(z.string().min(1).max(256), z.string().max(256)), 512, 'at most 512 bindings')

export const ssisScriptScanContractSchema = z.object({
  projectId: z.string().min(1).max(128),
  sourcePath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  packageId: z.string().min(1).max(128).optional(),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars).optional()
}).strict()
export type SsisScriptScanContractInput = z.infer<typeof ssisScriptScanContractSchema>

export const ssisScriptUpdateBindingsSchema = z.object({
  projectId: z.string().min(1).max(128),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  variableBindings: bindingRecordSchema.optional(),
  inputColumnBindings: bindingRecordSchema.optional(),
  outputColumnBindings: bindingRecordSchema.optional(),
  isLinked: z.boolean().optional(),
  sourcePath: z.string().min(1).max(ssisStudioLimits.maxPathChars).optional()
}).strict()
export type SsisScriptUpdateBindingsInput = z.infer<typeof ssisScriptUpdateBindingsSchema>

export const ssisScriptDetachSchema = z.object({
  projectId: z.string().min(1).max(128),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  writeUpdatedPackage: z.boolean().optional(),
  cleanGitMode: z.boolean().optional()
}).strict()
export type SsisScriptDetachInput = z.infer<typeof ssisScriptDetachSchema>

export const ssisNuGetPackageIdSchema = z.string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,126}[A-Za-z0-9])?$/)
  .refine(value => !value.includes('..'), 'Package ID must not contain consecutive dots.')

export const ssisNuGetPackageVersionSchema = z.string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.+-]{0,62}[A-Za-z0-9])?$/)
  .refine(value => !value.includes('..'), 'Package version must not contain consecutive dots.')

export const ssisScriptNuGetPackageRefSchema = z.object({
  id: ssisNuGetPackageIdSchema,
  version: ssisNuGetPackageVersionSchema
}).strict()

export const ssisScriptSharedLibraryRefSchema = z.object({
  path: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  targetFramework: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/).optional()
}).strict()

const scriptVariableNameSchema = z.string().min(1).max(256).refine(
  value => value.trim().length > 0 && !/[\u0000\r\n\u0085\u2028\u2029]/.test(value),
  'Script variable name must be non-empty and free of control characters.'
)

const scriptEntryPointSchema = z.string().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
const scriptSharedNameSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]{1,64}$/)

export const ssisScriptInspectTargetSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars)
}).strict()
export type SsisScriptInspectTargetInput = z.infer<typeof ssisScriptInspectTargetSchema>

export const ssisScriptEnsureExternalizedSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  tier: z.enum(ssisScriptTiers).optional(),
  role: z.enum(ssisScriptComponentRoles).optional(),
  initialPackages: z.array(ssisScriptNuGetPackageRefSchema).max(ssisScriptBuildLimits.maxPackageReferences).optional(),
  initialSharedLibraries: z.array(ssisScriptSharedLibraryRefSchema).max(ssisScriptBuildLimits.maxSharedLibraries).optional(),
  stripSourceBinaries: z.boolean().optional(),
  cleanGitMode: z.boolean().optional()
}).strict()
export type SsisScriptEnsureExternalizedInput = z.infer<typeof ssisScriptEnsureExternalizedSchema>

export const ssisScriptUpdateConfigSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  language: z.enum(ssisScriptLanguages).optional(),
  entryPoint: scriptEntryPointSchema.optional(),
  readOnlyVariables: z.array(scriptVariableNameSchema).max(ssisScriptBuildLimits.maxVariables).optional(),
  readWriteVariables: z.array(scriptVariableNameSchema).max(ssisScriptBuildLimits.maxVariables).optional(),
  cleanGitMode: z.boolean().optional()
}).strict().refine(
  input => (input.readOnlyVariables?.length ?? 0) + (input.readWriteVariables?.length ?? 0) <= ssisScriptBuildLimits.maxVariables,
  `At most ${ssisScriptBuildLimits.maxVariables} total variables are allowed.`
)
export type SsisScriptUpdateConfigInput = z.infer<typeof ssisScriptUpdateConfigSchema>

export const ssisScriptSyncWrappersSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars)
}).strict()
export type SsisScriptSyncWrappersInput = z.infer<typeof ssisScriptSyncWrappersSchema>

export const ssisScriptLinkSharedSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  sharedSourcePath: z.string().min(1).max(ssisStudioLimits.maxPathChars),
  cleanGitMode: z.boolean().optional()
}).strict()
export type SsisScriptLinkSharedInput = z.infer<typeof ssisScriptLinkSharedSchema>

export const ssisScriptPromoteToSharedSchema = z.object({
  projectId: z.string().min(1).max(128).optional(),
  packageId: z.string().min(1).max(128),
  targetId: z.string().min(1).max(ssisStudioLimits.maxNameChars),
  sharedName: scriptSharedNameSchema,
  removeLocalFolder: z.boolean().optional(),
  cleanGitMode: z.boolean().optional()
}).strict()
export type SsisScriptPromoteToSharedInput = z.infer<typeof ssisScriptPromoteToSharedSchema>
