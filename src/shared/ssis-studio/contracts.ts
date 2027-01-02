// Shared contracts for SSIS Studio (renderer <-> main opaque-handle API & main-only Varia.Backend RPCs).
// Erasable TypeScript where imported by Node scripts.
import type { SsisStudioExpressionMainMethods } from './expressions.ts'

import type { SsisStudioConnectionMainMethods } from './connections.ts'
import type { SsisStudioWinFormsMainMethods } from './winforms.ts'
import type { SsisStudioDataFlowMainMethods } from './dataflow.ts'
import type { SsisStudioDeployMainMethods } from './deploy.ts'
import type { SsisStudioDiagnosticsMainMethods } from './diagnostics.ts'
import type { SsisStudioScriptMainMethods } from './scripts.ts'
import type { SsisStudioSearchMainMethods } from './search.ts'
import type { SsisStudioEnvMatrixMainMethods } from './env-matrix.ts'
import type { SsisStudioBlueprintsMainMethods } from './blueprints.ts'
import type { SsisStudioDiffMainMethods } from './diff.ts'
import type { SsisStudioPerfMainMethods } from './perf.ts'
import type { SsisPluginEntry, SsisPluginToolProbeGroup } from './plugins.ts'
import type { SsisStudioPropertiesMainMethods } from './properties.ts'
import type { SsisStudioPackageFileMainMethods } from './package-files.ts'

import type {
  SsisEventHandlerDto,
  SsisExecutableDto,
  SsisLayoutSidecarDto,
  SsisPackagePropertiesDto,
  SsisPrecedenceConstraintDto,
  SsisSavePackageGraphResult,
  SsisSavePackageLayoutResult
} from './graph.ts'

export const ssisTargetVersions = ['SQLServer2019', 'SQLServer2022', 'SQLServer2025'] as const
export type SsisTargetServerVersion = typeof ssisTargetVersions[number]

export const ssisDeploymentModels = ['Project', 'Package'] as const
export type SsisDeploymentModel = typeof ssisDeploymentModels[number]

export const ssisProtectionLevels = [
  'DontSaveSensitive',
  'EncryptSensitiveWithUserKey',
  'EncryptSensitiveWithPassword',
  'EncryptAllWithPassword',
  'EncryptAllWithUserKey',
  'ServerStorage'
] as const
export type SsisProtectionLevel = typeof ssisProtectionLevels[number]
/** Whether files saved with this level leave the values of sensitive parameters out. */
export const ssisLeavesSecretsOut = (level: SsisProtectionLevel): boolean => level === 'DontSaveSensitive' || level === 'ServerStorage'

export const ssisProjectStates = ['loaded', 'locked', 'unloaded', 'error'] as const
export type SsisProjectState = typeof ssisProjectStates[number]

export const ssisSecretSlotKinds = ['projectParam', 'packageParam', 'connectionPassword', 'variable'] as const
export type SsisSecretSlotKind = typeof ssisSecretSlotKinds[number]

export const ssisStudioLimits = {
  maxOpenSolutions: 12,
  maxPathChars: 4096,
  maxNameChars: 260,
  maxProjectsPerSolution: 128,
  maxPackagesPerProject: 512,
  maxConnectionsPerProject: 256,
  maxParamsPerProject: 512,
  maxScriptsPerProject: 512,
  maxLayoutsPerProject: 512,
  maxPasswordChars: 1024,
  maxSecretValueChars: 65_536,
  maxSecretSlotKeyChars: 256,
  maxVaultEntries: 200,
  maxBatchProjects: 64,
  maxCancelIds: 64,
  maxDescriptionChars: 4096,
  maxAliasChars: 64
} as const

export const ssisWorkspaceOpenModes = ['add', 'replace'] as const
export type SsisWorkspaceOpenMode = typeof ssisWorkspaceOpenModes[number]

export interface SsisPackageNode {
  readonly id: string
  readonly name: string
  readonly relativePath: string
  readonly entryPoint: boolean
  readonly dtsId?: string
  readonly protectionLevel: SsisProtectionLevel
  readonly executableCount: number
  readonly hasLayoutSidecar: boolean
  readonly dirty?: boolean
}

export interface SsisConnectionSummary {
  readonly id: string
  readonly name: string
  readonly relativePath: string
  readonly creationName: string
  readonly hasSensitive: boolean
}

export interface SsisScriptNode {
  readonly id: string
  readonly name: string
  readonly relativePath: string
  readonly packageName: string
  readonly taskName: string
  readonly isLinked?: boolean
}

export interface SsisLayoutNode {
  readonly id: string
  readonly name: string
  readonly relativePath: string
}

export interface SsisProjectSummary {
  readonly id: string
  readonly name: string
  readonly projectKey: string
  readonly relativePath: string
  readonly isExternal: boolean
  readonly trusted: boolean
  readonly state: SsisProjectState
  readonly vaultUnlocked: boolean
  readonly startup: boolean
  readonly deploymentModel: SsisDeploymentModel
  readonly targetServerVersion: SsisTargetServerVersion
  readonly protectionLevel: SsisProtectionLevel
  readonly requiresPassword: boolean
  readonly hasProjectParams: boolean
  readonly projectParamCount: number
  readonly sensitiveParamCount: number
  readonly packages: readonly SsisPackageNode[]
  readonly connectionManagers: readonly SsisConnectionSummary[]
  readonly externalScripts: readonly SsisScriptNode[]
  readonly variaLayouts: readonly SsisLayoutNode[]
  readonly error?: string
}

export type SsisHostTargetBandView = '15.0' | '16.0' | '17.0'

export interface SsisHostStatusView {
  readonly supported: boolean
  readonly status: 'standby' | 'starting' | 'ready' | 'unresponsive' | 'failed' | 'stopped' | 'unsupported'
  readonly targetBand?: SsisHostTargetBandView
  readonly pid?: number
  readonly installedBands?: readonly SsisHostTargetBandView[]
}

export interface SsisWorkspaceSnapshot {
  readonly kind: 'none' | 'solution' | 'project' | 'standalone'
  readonly solutionId?: string
  readonly name: string
  readonly displayLocation: string
  /** Set by main while another open solution is shown under the same name: a short text, usually a folder's name, that tells them apart. A label only, never a path. */
  readonly folderLabel?: string
  readonly format?: 'sln' | 'slnx'
  readonly trusted: boolean
  readonly startupProjectId?: string
  readonly projects: readonly SsisProjectSummary[]
  readonly standalonePackage?: SsisPackageNode
  readonly vaultAvailable: boolean
  readonly vaultReason?: 'no-keyring' | 'unknown-backend' | 'unavailable'
  readonly hostState: SsisHostStatusView
  readonly alias?: string
  readonly color?: string
  readonly favorite?: boolean
  readonly workspaces?: readonly SsisWorkspaceSnapshot[]
  readonly activeSolutionId?: string
  readonly alreadyOpen?: boolean
}

/** Renderer-safe vault metadata. Never carries ciphertext or plaintext passwords. */
export interface SsisVaultEntryView {
  readonly id: string
  readonly projectName: string
  readonly projectKey: string
  readonly savedAt: string
}

export interface SsisVaultListResult {
  readonly available: boolean
  readonly reason?: 'no-keyring' | 'unknown-backend' | 'unavailable'
  readonly entries: readonly SsisVaultEntryView[]
  readonly warning?: string
}

export interface SsisRecentView {
  readonly id: string
  readonly name: string
  readonly displayPath: string
  readonly kind: 'sln' | 'slnx' | 'dtproj' | 'dtsx'
  readonly openedAt: string
  readonly pinned: boolean
  readonly favorite?: boolean
  readonly alias?: string
  readonly color?: string
  readonly targetSqlVersion?: string
  readonly projectCount?: number
}

export interface SsisOpenDialogOptions {
  readonly mode?: SsisWorkspaceOpenMode
  readonly requestId?: string
}

export interface SsisCloseSolutionInput {
  readonly solutionId?: string
  readonly all?: boolean
}

export interface SsisUpdateSolutionMetaInput {
  readonly recentId?: string
  readonly solutionId?: string
  readonly alias?: string | null
  readonly color?: string | null
  readonly favorite?: boolean
}

export interface SsisUpdateSolutionMetaResult {
  readonly workspace: SsisWorkspaceSnapshot
  readonly recent: readonly SsisRecentView[]
}

export interface SsisPickedFolder {
  readonly locationId: string
  readonly displayPath: string
}

export interface SsisCreateProjectInput {
  readonly mode: 'newSolution' | 'addToSolution'
  readonly openMode?: SsisWorkspaceOpenMode
  readonly solutionId?: string
  readonly solutionName?: string
  readonly projectName: string
  readonly locationId?: string
  readonly deploymentModel: SsisDeploymentModel
  readonly targetServerVersion: SsisTargetServerVersion
  readonly protectionLevel: SsisProtectionLevel
  readonly password?: string
  readonly rememberPassword?: boolean
  readonly cleanGitMode: boolean
  readonly requestId?: string
}

export interface SsisUnlockProjectInput {
  readonly projectId: string
  readonly password: string
  readonly rememberInVault: boolean
  readonly tryOtherLocked: boolean
  readonly requestId?: string
}

export interface SsisUnlockProjectResult {
  readonly workspace: SsisWorkspaceSnapshot
  readonly unlockedProjectIds: readonly string[]
  readonly failedProjectIds: readonly string[]
  readonly savedToVault: boolean
  readonly warning?: string
}

export interface SsisSetSecretInput {
  readonly projectId: string
  readonly slotKind: SsisSecretSlotKind
  readonly ownerId: string
  readonly secretName: string
  readonly value: string
  readonly requestId?: string
}

export interface SsisCreatePackageInput {
  readonly projectId: string
  readonly packageName: string
  readonly cleanGitMode?: boolean
  readonly requestId?: string
}

export interface SsisRenamePackageInput {
  readonly projectId: string
  readonly packageId: string
  readonly newName: string
  readonly requestId?: string
}

export interface SsisDuplicatePackageInput {
  readonly projectId: string
  readonly packageId: string
  readonly newName?: string
  readonly requestId?: string
}

export interface SsisDeletePackageInput {
  readonly projectId: string
  readonly packageId: string
  readonly requestId?: string
}

export interface SsisSetEntryPointPackageInput {
  readonly projectId: string
  readonly packageId: string
  readonly requestId?: string
}

export interface SsisPackageCrudResult {
  readonly workspace: SsisWorkspaceSnapshot
  readonly packageId: string
  readonly packageName: string
  readonly oldPackageId?: string
}

export interface SsisDeletePackageResult {
  readonly workspace: SsisWorkspaceSnapshot
  readonly deletedPackageId: string
}

export interface BackendSsisPackageMutationResult {
  readonly name: string
  readonly relativePath: string
  readonly dtsId?: string
}

// ============================================================================
// Main-only Varia.Backend RPC shapes (never exposed in renderer requestSchemas)
// ============================================================================

export interface BackendSsisPackageInfo {
  readonly name: string
  readonly relativePath: string
  readonly entryPoint: boolean
  readonly dtsId?: string
  readonly protectionLevel: SsisProtectionLevel
  readonly executableCount: number
  readonly hasLayoutSidecar: boolean
}

export interface BackendSsisConnectionInfo {
  readonly name: string
  readonly relativePath: string
  readonly creationName: string
  readonly hasSensitive: boolean
}

export interface BackendSsisScriptInfo {
  readonly name: string
  readonly relativePath: string
  readonly packageName: string
  readonly taskName: string
}

export interface BackendSsisLayoutInfo {
  readonly name: string
  readonly relativePath: string
}

export interface BackendSsisSolutionProjectEntry {
  readonly name: string
  readonly relativePath: string
  readonly projectGuid: string
  readonly isExternal: boolean
}

export interface BackendSsisProjectResult {
  readonly solutionSessionId: string
  readonly projectKey: string
  readonly name: string
  readonly deploymentModel: SsisDeploymentModel
  readonly targetServerVersion: SsisTargetServerVersion
  readonly protectionLevel: SsisProtectionLevel
  readonly requiresPassword: boolean
  readonly locked: boolean
  readonly hasProjectParams: boolean
  readonly projectParamCount: number
  readonly sensitiveParamCount: number
  readonly packages: readonly BackendSsisPackageInfo[]
  readonly connectionManagers: readonly BackendSsisConnectionInfo[]
  readonly externalScripts: readonly BackendSsisScriptInfo[]
  readonly variaLayouts: readonly BackendSsisLayoutInfo[]
}

export interface BackendSsisOpenSolutionResult {
  readonly solutionSessionId: string
  readonly name: string
  readonly format: 'sln' | 'slnx'
  readonly projects: readonly BackendSsisSolutionProjectEntry[]
}

export interface BackendSsisCreateProjectResult {
  readonly solutionSessionId: string
  readonly solutionPath?: string
  readonly projectPath: string
  readonly projectGuid: string
  readonly project: BackendSsisProjectResult
}

export interface BackendSsisStandaloneResult {
  readonly solutionSessionId: string
  readonly package: BackendSsisPackageInfo
  readonly requiresPassword: boolean
  readonly locked: boolean
}

/** Main-only Varia.Backend RPCs on the dedicated `ssisStudio` lane. */
export interface SsisStudioMainMethods extends SsisStudioExpressionMainMethods, SsisStudioConnectionMainMethods, SsisStudioWinFormsMainMethods, SsisStudioDataFlowMainMethods, SsisStudioDeployMainMethods, SsisStudioDiagnosticsMainMethods, SsisStudioScriptMainMethods, SsisStudioSearchMainMethods, SsisStudioEnvMatrixMainMethods, SsisStudioBlueprintsMainMethods, SsisStudioDiffMainMethods, SsisStudioPerfMainMethods, SsisStudioPropertiesMainMethods, SsisStudioPackageFileMainMethods {
  'ssisStudio.openSolution': {
    params: { readonly rootPath: string; readonly solutionPath: string }
    result: BackendSsisOpenSolutionResult
  }
  'ssisStudio.openProject': {
    params: { readonly solutionSessionId?: string; readonly rootPath: string; readonly projectPath: string; readonly projectKey: string }
    result: BackendSsisProjectResult
  }
  'ssisStudio.createProject': {
    params: {
      readonly solutionSessionId?: string
      readonly rootPath: string
      readonly solutionPath?: string
      readonly solutionName?: string
      readonly projectName: string
      readonly deploymentModel: SsisDeploymentModel
      readonly targetServerVersion: SsisTargetServerVersion
      readonly protectionLevel: SsisProtectionLevel
      readonly cleanGitMode: boolean
      readonly password?: string
    }
    result: BackendSsisCreateProjectResult
  }
  'ssisStudio.closeSolution': {
    params: { readonly solutionSessionId: string }
    result: { readonly closed: boolean }
  }
  'ssisStudio.loadProject': {
    params: { readonly solutionSessionId: string; readonly rootPath: string; readonly projectPath: string; readonly projectKey: string }
    result: BackendSsisProjectResult
  }
  'ssisStudio.unloadProject': {
    params: { readonly solutionSessionId: string; readonly projectKey: string }
    result: { readonly unloaded: boolean }
  }
  'ssisStudio.unlockProject': {
    params: { readonly solutionSessionId: string; readonly rootPath: string; readonly projectPath: string; readonly projectKey: string; readonly password: string }
    result: BackendSsisProjectResult
  }
  'ssisStudio.openStandalonePackage': {
    params: { readonly rootPath: string; readonly packagePath: string }
    result: BackendSsisStandaloneResult
  }
  'ssisStudio.createPackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly packageName: string
      readonly cleanGitMode?: boolean
    }
    result: BackendSsisPackageMutationResult
  }
  'ssisStudio.addExistingPackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly sourcePackagePath: string
    }
    result: BackendSsisPackageMutationResult
  }
  'ssisStudio.renamePackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly packagePath: string
      readonly newName: string
    }
    result: BackendSsisPackageMutationResult
  }
  'ssisStudio.duplicatePackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly packagePath: string
      readonly newName?: string
    }
    result: BackendSsisPackageMutationResult
  }
  'ssisStudio.deletePackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly packagePath: string
    }
    result: { readonly deleted: boolean; readonly relativePath: string }
  }
  'ssisStudio.setEntryPointPackage': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly packagePath: string
    }
    result: { readonly updated: boolean; readonly relativePath: string }
  }
  'ssisStudio.setSecret': {
    params: {
      readonly solutionSessionId: string
      readonly projectKey: string
      readonly slotKind: SsisSecretSlotKind
      readonly ownerId: string
      readonly secretName: string
      readonly value: string
    }
    result: { readonly stored: boolean }
  }
  'ssisStudio.loadPackageGraph': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
    }
    result: {
      readonly packageName: string
      readonly dtsId: string
      readonly refId: string
      readonly protectionLevel: SsisProtectionLevel
      readonly packageProperties: SsisPackagePropertiesDto
      readonly executables: readonly SsisExecutableDto[]
      readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
      readonly eventHandlers: readonly SsisEventHandlerDto[]
      readonly layout: SsisLayoutSidecarDto
      readonly fileSha256?: string
    }
  }
  'ssisStudio.savePackageGraph': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly packageProperties?: SsisPackagePropertiesDto
      readonly executables: readonly SsisExecutableDto[]
      readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
      readonly eventHandlers: readonly SsisEventHandlerDto[]
      readonly layout?: SsisLayoutSidecarDto
      readonly cleanGitMode?: boolean
      readonly baseSha256?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisSavePackageGraphResult
  }
  'ssisStudio.savePackageLayout': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly layout: SsisLayoutSidecarDto
    }
    result: SsisSavePackageLayoutResult
  }
  'ssisStudio.portability.analyze': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly targetCapabilities?: {
        readonly targetId: string
        readonly kind: 'localCrossPlatform' | 'localWindows' | 'remoteWindows' | 'hybridSplit'
        readonly os: 'win32' | 'linux' | 'darwin'
        readonly arch: string
        readonly ssisBand?: string
        readonly installedProviders?: readonly string[]
        readonly installedExtensions?: readonly string[]
        readonly installedTools?: readonly string[]
        readonly supportsWindowsAuth?: boolean
        readonly supportsMsdtc?: boolean
        readonly supportsUnixOdbc?: boolean
        readonly remoteWinFormsModes?: readonly ('embedded-stream' | 'rdp-remoteapp')[]
        readonly latencyMs?: number
      }
      readonly sharedFileRoots?: readonly string[]
    }
    result: {
      readonly packageName: string
      readonly protectionLevel: string
      readonly overallTier: SsisPortabilityTier
      readonly summary: {
        readonly overallTier: SsisPortabilityTier
        readonly nativeCount: number
        readonly translatedCount: number
        readonly windowsRequiredCount: number
        readonly missingDependencyCount: number
        readonly hybridEligible: boolean
        readonly hybridBlockedReasons: readonly string[]
        readonly hybridLeafNodeIds?: readonly string[]
      }
      readonly findings: readonly SsisPortabilityFindingDto[]
      readonly nodeTiers: Readonly<Record<string, SsisPortabilityTier>>
      readonly truncated: boolean
      readonly elapsedMs: number
      readonly targetVerdict?: {
        readonly targetId: string
        readonly targetKind: string
        readonly canExecute: boolean
        readonly effectiveTier: SsisPortabilityTier
        readonly summary: string
        readonly blockers: readonly SsisPortabilityFindingDto[]
        readonly warnings: readonly SsisPortabilityFindingDto[]
        readonly infoNotes: readonly SsisPortabilityFindingDto[]
        readonly recommendedActions: readonly SsisPortabilityRemediationDto[]
      }
    }
  }
  'ssisStudio.portability.applyTierBMigration': {
    params: {
      readonly rootPath: string
      readonly sourcePath: string
      readonly updatedSourceFiles?: Readonly<Record<string, string>>
      readonly targetFramework?: string
      readonly solutionSessionId?: string
    }
    result: {
      readonly sourcePath: string
      readonly previousTier: string
      readonly newTier: string
      readonly targetFramework: string
      readonly updatedFiles: readonly string[]
    }
  }
  'ssisStudio.plugins.list': {
    params: {
      readonly workspaceRoot?: string
      readonly storeRoot?: string
      readonly trustedPublisherKeys?: readonly string[]
    }
    result: {
      readonly storeRoot: string
      readonly currentOs: string
      readonly plugins: readonly SsisPluginEntry[]
    }
  }
  'ssisStudio.plugins.install': {
    params: {
      readonly archivePath: string
      readonly workspaceTrusted: boolean
      readonly workspaceRoot?: string
      readonly pinToWorkspace?: boolean
      readonly storeRoot?: string
      readonly trustedPublisherKeys?: readonly string[]
    }
    result: {
      readonly plugin: SsisPluginEntry
    }
  }
  'ssisStudio.plugins.remove': {
    params: {
      readonly id: string
      readonly version: string
      readonly workspaceRoot?: string
      readonly workspaceTrusted?: boolean
      readonly storeRoot?: string
    }
    result: {
      readonly id: string
      readonly version: string
      readonly removed: boolean
    }
  }
  'ssisStudio.plugins.pin': {
    params: {
      readonly workspaceRoot: string
      readonly id: string
      readonly version: string
      readonly workspaceTrusted: boolean
      readonly storeRoot?: string
    }
    result: {
      readonly plugin: SsisPluginEntry
    }
  }
  'ssisStudio.plugins.probeTools': {
    params: {
      readonly workspaceTrusted: boolean
      readonly workspaceRoot?: string
      readonly id?: string
      readonly version?: string
      readonly timeoutMs?: number
      readonly storeRoot?: string
    }
    result: {
      readonly results: readonly SsisPluginToolProbeGroup[]
    }
  }
}

export type SsisPortabilityTier =
  | 'nativeCrossPlatform'
  | 'translatedCrossPlatform'
  | 'windowsRequired'
  | 'missingDependency'

export interface SsisPortabilityRemediationDto {
  readonly kind: string
  readonly label: string
  readonly targetId?: string
  readonly nodeId?: string
  readonly scriptSourcePath?: string
  readonly parameterName?: string
}

export interface SsisPortabilityFindingDto {
  readonly id: string
  readonly ruleCode: string
  readonly tier: SsisPortabilityTier
  readonly category: string
  readonly surface: string
  readonly nodeName: string
  readonly title: string
  readonly message: string
  readonly nodeId?: string
  readonly dataFlowTaskId?: string
  readonly providerOrComponent?: string
  readonly remediation?: SsisPortabilityRemediationDto
}

export type SsisStudioBackendMethod = keyof SsisStudioMainMethods
