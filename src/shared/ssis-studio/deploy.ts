// Shared contracts & strict zod schemas for PR 5A:
// Cross-platform .ispac builder, Package Deployment export, Pre-Deploy Diff,
// streaming SSISDB deploy, and streaming SSISDB / local .ispac import.
// Erasable TypeScript where imported by Node scripts.
import { z } from 'zod'
import { ssisProtectionLevels, type SsisProtectionLevel, type SsisWorkspaceSnapshot } from './contracts.ts'
import type { SsisRuntimeDeploymentMode } from './scripts.ts'

export const ssisDeployLimits = {
  maxFolderNameChars: 128,
  maxProjectNameChars: 128,
  maxConfigChars: 128,
  maxPasswordChars: 1024,
  maxMsdbFolderChars: 260,
  maxIdChars: 256
} as const

export const ssisBuildModes = ['ispac', 'packageDeployment'] as const
export type SsisBuildMode = typeof ssisBuildModes[number]

export const ssisImportSources = ['ssisdb', 'localIspac'] as const
export type SsisImportSource = typeof ssisImportSources[number]

export const ssisDiffChangeKinds = ['added', 'removed', 'modified', 'unchanged'] as const
export type SsisDiffChangeKind = typeof ssisDiffChangeKinds[number]

export interface SsisTierBDiagnosticView {
  readonly packageName: string
  readonly scriptName: string
  readonly sourcePath: string
  readonly targetFramework: string
  readonly deliveryMode: string
  readonly proxyPathParameter: string
  readonly runtimeDeployment?: SsisRuntimeDeploymentMode
}

export type TierBScriptSummary = SsisTierBDiagnosticView

export interface SsisBuildIspacInput {
  readonly projectId: string
  readonly mode?: SsisBuildMode
  readonly configuration?: string
  readonly protectionLevel?: SsisProtectionLevel
  readonly password?: string
  readonly msdbFolderPath?: string
  readonly cleanGitStripDesignTime?: boolean
  readonly requestId?: string
}

/** Renderer-safe build result carrying an opaque `artifactId` (never raw filesystem paths). */
export interface SsisBuildIspacView {
  readonly mode: SsisBuildMode
  readonly projectId: string
  readonly projectName: string
  readonly artifactId?: string
  readonly displayOutput: string
  readonly displayDtsConfig?: string
  readonly displayMsdbManifest?: string
  readonly sizeBytes: number
  readonly sha256Hex?: string
  readonly protectionLevel: SsisProtectionLevel | string
  readonly targetServerVersion: string
  readonly packageNames: readonly string[]
  readonly connectionManagerNames: readonly string[]
  readonly projectParameterCount: number
  readonly injectedScriptCount: number
  readonly tierBScripts: readonly SsisTierBDiagnosticView[]
  readonly hasProxyPathParameter: boolean
  readonly warnings: readonly string[]
}

export interface SsisCatalogProjectView {
  readonly projectId: number
  readonly name: string
  readonly description?: string | null
  readonly objectVersionLsn: number
  readonly lastDeployedTime?: string | null
  readonly packageCount: number
}

export interface SsisCatalogFolderView {
  readonly folderId: number
  readonly name: string
  readonly description?: string | null
  readonly projects: readonly SsisCatalogProjectView[]
}

export interface SsisCrossFolderProjectMatch {
  readonly folderId: number
  readonly folderName: string
  readonly projectId: number
  readonly projectName: string
  readonly objectVersionLsn: number
  readonly packageCount: number
  readonly lastDeployedTime?: string | null
}

/**
 * Finds projects with the same name (case-insensitive) already deployed in a different SSISDB
 * folder on the same server so DeployModal can warn the user before creating a duplicate copy.
 */
export function findCrossFolderProjectDuplicates(
  folders: readonly SsisCatalogFolderView[],
  selectedFolderName: string,
  targetProjectName: string
): SsisCrossFolderProjectMatch[] {
  const normalizedProject = targetProjectName.trim().toLowerCase()
  if (!normalizedProject) return []
  const normalizedFolder = selectedFolderName.trim().toLowerCase()
  const matches: SsisCrossFolderProjectMatch[] = []
  for (const folder of folders) {
    if (folder.name.trim().toLowerCase() === normalizedFolder) continue
    for (const project of folder.projects) {
      if (project.name.trim().toLowerCase() === normalizedProject) {
        matches.push({
          folderId: folder.folderId,
          folderName: folder.name,
          projectId: project.projectId,
          projectName: project.name,
          objectVersionLsn: project.objectVersionLsn,
          packageCount: project.packageCount,
          lastDeployedTime: project.lastDeployedTime ?? null
        })
      }
    }
  }
  matches.sort((a, b) => a.folderName.localeCompare(b.folderName, 'en', { sensitivity: 'base' }))
  return matches
}

/** Finds an existing catalog project matching `targetProjectName` inside `selectedFolderName` (case-insensitive). */
export function findCatalogProjectInFolder(
  folders: readonly SsisCatalogFolderView[],
  selectedFolderName: string,
  targetProjectName: string
): SsisCatalogProjectView | undefined {
  const normalizedFolder = selectedFolderName.trim().toLowerCase()
  const normalizedProject = targetProjectName.trim().toLowerCase()
  if (!normalizedFolder || !normalizedProject) return undefined
  const folder = folders.find(f => f.name.trim().toLowerCase() === normalizedFolder)
  if (!folder) return undefined
  return folder.projects.find(p => p.name.trim().toLowerCase() === normalizedProject)
}

export interface SsisIspacDiffItemView {
  readonly category: string
  readonly name: string
  readonly change: SsisDiffChangeKind
  readonly detail: string
}

export interface SsisIspacDiffView {
  readonly isNewProject: boolean
  readonly remoteRevisionLsn?: number | null
  readonly remoteLastDeployed?: string | null
  readonly addedCount: number
  readonly removedCount: number
  readonly modifiedCount: number
  readonly unchangedCount: number
  readonly items: readonly SsisIspacDiffItemView[]
}

export interface SsisListCatalogInput {
  readonly connectionId: string
  readonly requestId?: string
}

export interface SsisDiffDeployInput {
  readonly connectionId: string
  readonly projectId: string
  readonly folderName: string
  readonly projectName: string
  readonly artifactId?: string
  readonly configuration?: string
  readonly requestId?: string
}

export interface SsisDiffDeployView {
  readonly catalogAvailable: boolean
  readonly authMode: string
  readonly engineEdition: number
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly catalogError?: string | null
  readonly catalogErrorCode?: string | null
  readonly folders: readonly SsisCatalogFolderView[]
  readonly diff?: SsisIspacDiffView | null
  readonly warnings: readonly string[]
}

export interface SsisDeployProjectInput {
  readonly connectionId: string
  readonly projectId: string
  readonly folderName: string
  readonly projectName: string
  readonly artifactId?: string
  readonly configuration?: string
  readonly protectionLevel?: SsisProtectionLevel
  readonly password?: string
  readonly createFolderIfMissing?: boolean
  readonly requestId?: string
}

export interface SsisDeployProjectView {
  readonly ok: boolean
  readonly folderName: string
  readonly projectName: string
  readonly operationId?: number | null
  readonly folderCreated: boolean
  readonly ispacSizeBytes: number
  readonly elapsedMs: number
  readonly errorCode?: string | null
  readonly errorMessage?: string | null
  readonly tierBScripts?: readonly SsisTierBDiagnosticView[]
  readonly warnings?: readonly string[]
}

export interface SsisPickedIspacFile {
  readonly fileId: string
  readonly displayName: string
  readonly sizeBytes: number
}

export interface SsisImportProjectInput {
  readonly source: SsisImportSource
  readonly locationId: string
  readonly connectionId?: string
  readonly folderName?: string
  readonly projectName?: string
  readonly ispacFileId?: string
  readonly projectNameOverride?: string
  readonly password?: string
  readonly cleanGitMode?: boolean
  readonly extractScripts?: boolean
  readonly createSolution?: boolean
  readonly openAfterImport?: boolean
  readonly mode?: 'add' | 'replace'
  readonly requestId?: string
}

export interface SsisImportProjectView {
  readonly ok: boolean
  readonly projectName: string
  readonly displayDestination: string
  readonly protectionLevel: string
  readonly targetServerVersion: string
  readonly importedPackages: readonly string[]
  readonly importedConnectionManagers: readonly string[]
  readonly projectParameterCount: number
  readonly extractedScriptCount: number
  readonly totalUncompressedBytes: number
  readonly elapsedMs: number
  readonly warnings: readonly string[]
  readonly workspace?: SsisWorkspaceSnapshot
}

const opaqueId = z.string().min(1).max(ssisDeployLimits.maxIdChars)
const uuidId = z.string().uuid()
const catalogName = z.string().trim().min(1).max(ssisDeployLimits.maxFolderNameChars).refine(v => !v.includes('\0'), 'Must not contain NUL.')
const optionalRequestId = z.string().uuid().optional()

export const ssisBuildIspacSchema = z.object({
  projectId: opaqueId,
  mode: z.enum(ssisBuildModes).optional(),
  configuration: z.string().trim().min(1).max(ssisDeployLimits.maxConfigChars).optional(),
  protectionLevel: z.enum(ssisProtectionLevels).optional(),
  password: z.string().max(ssisDeployLimits.maxPasswordChars).optional(),
  msdbFolderPath: z.string().trim().min(1).max(ssisDeployLimits.maxMsdbFolderChars).optional(),
  cleanGitStripDesignTime: z.boolean().optional(),
  requestId: optionalRequestId
}).strict()

export const ssisListCatalogSchema = z.object({
  connectionId: uuidId,
  requestId: optionalRequestId
}).strict()

export const ssisDiffDeploySchema = z.object({
  connectionId: uuidId,
  projectId: opaqueId,
  folderName: catalogName,
  projectName: catalogName,
  artifactId: opaqueId.optional(),
  configuration: z.string().trim().min(1).max(ssisDeployLimits.maxConfigChars).optional(),
  requestId: optionalRequestId
}).strict()

export const ssisDeployProjectSchema = z.object({
  connectionId: uuidId,
  projectId: opaqueId,
  folderName: catalogName,
  projectName: catalogName,
  artifactId: opaqueId.optional(),
  configuration: z.string().trim().min(1).max(ssisDeployLimits.maxConfigChars).optional(),
  protectionLevel: z.enum(ssisProtectionLevels).optional(),
  password: z.string().max(ssisDeployLimits.maxPasswordChars).optional(),
  createFolderIfMissing: z.boolean().optional(),
  requestId: optionalRequestId
}).strict()

export const ssisImportProjectSchema = z.object({
  source: z.enum(ssisImportSources),
  locationId: opaqueId,
  connectionId: uuidId.optional(),
  folderName: catalogName.optional(),
  projectName: catalogName.optional(),
  ispacFileId: opaqueId.optional(),
  projectNameOverride: catalogName.optional(),
  password: z.string().max(ssisDeployLimits.maxPasswordChars).optional(),
  cleanGitMode: z.boolean().optional(),
  extractScripts: z.boolean().optional(),
  createSolution: z.boolean().optional(),
  openAfterImport: z.boolean().optional(),
  mode: z.enum(['add', 'replace']).optional(),
  requestId: optionalRequestId
}).strict().superRefine((val, ctx) => {
  if (val.source === 'ssisdb') {
    if (!val.connectionId) ctx.addIssue({ code: 'custom', message: 'connectionId is required for SSISDB import.', path: ['connectionId'] })
    if (!val.folderName) ctx.addIssue({ code: 'custom', message: 'folderName is required for SSISDB import.', path: ['folderName'] })
    if (!val.projectName) ctx.addIssue({ code: 'custom', message: 'projectName is required for SSISDB import.', path: ['projectName'] })
  } else if (val.source === 'localIspac') {
    if (!val.ispacFileId) ctx.addIssue({ code: 'custom', message: 'ispacFileId is required for local .ispac import.', path: ['ispacFileId'] })
  }
})

/** Backend-side main-only RPC contracts for PR 5A (never renderer-callable). */
export interface BackendSsisBuildIspacResult {
  readonly mode: SsisBuildMode
  readonly projectName: string
  readonly ispacPath?: string | null
  readonly stagedBinDirectory: string
  readonly exportDirectory?: string | null
  readonly dtsConfigPath?: string | null
  readonly msdbManifestPath?: string | null
  readonly sizeBytes: number
  readonly sha256Hex?: string | null
  readonly protectionLevel: string
  readonly targetServerVersion: string
  readonly packageNames: readonly string[]
  readonly connectionManagerNames: readonly string[]
  readonly projectParameterCount: number
  readonly injectedScriptCount: number
  readonly tierBScripts: readonly SsisTierBDiagnosticView[]
  readonly hasProxyPathParameter: boolean
  readonly warnings: readonly string[]
}

export interface BackendSsisDiffDeployResult {
  readonly catalogAvailable: boolean
  readonly authMode: string
  readonly engineEdition: number
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly catalogError?: string | null
  readonly catalogErrorCode?: string | null
  readonly folders: readonly SsisCatalogFolderView[]
  readonly diff?: SsisIspacDiffView | null
  readonly warnings: readonly string[]
}

export interface BackendSsisDeployProjectResult {
  readonly ok: boolean
  readonly folderName: string
  readonly projectName: string
  readonly operationId?: number | null
  readonly folderCreated: boolean
  readonly ispacSizeBytes: number
  readonly elapsedMs: number
  readonly errorCode?: string | null
  readonly errorMessage?: string | null
}

export interface BackendSsisImportProjectResult {
  readonly ok: boolean
  readonly projectName: string
  readonly destinationRoot: string
  readonly solutionPath?: string | null
  readonly projectFilePath: string
  readonly protectionLevel: string
  readonly targetServerVersion: string
  readonly importedPackages: readonly string[]
  readonly importedConnectionManagers: readonly string[]
  readonly projectParameterCount: number
  readonly extractedScriptCount: number
  readonly totalUncompressedBytes: number
  readonly elapsedMs: number
  readonly warnings: readonly string[]
}

export interface SsisStudioCompiledScriptRef {
  readonly packageName: string
  readonly targetId: string
  readonly assemblyPath: string
  readonly assemblySha256?: string
  readonly tierBWorkerSha256?: string
  readonly assemblyName?: string
  readonly tier?: 'TierA' | 'TierB'
  readonly tierBWorkerPath?: string
  readonly tierBWorkerFileName?: string
  readonly tierBDeliveryMode?: string
}

export interface SsisStudioDeployMainMethods {
  'ssisStudio.buildIspac': {
    params: {
      readonly rootPath: string
      readonly projectPath: string
      readonly trusted: boolean
      readonly mode?: SsisBuildMode
      readonly configuration?: string
      readonly protectionLevel?: SsisProtectionLevel
      readonly password?: string
      readonly outputDirectory?: string
      readonly msdbFolderPath?: string
      readonly cleanGitStripDesignTime?: boolean
      readonly compiledScripts?: readonly SsisStudioCompiledScriptRef[]
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: BackendSsisBuildIspacResult
  }
  'ssisStudio.diffDeploy': {
    params: {
      readonly connectionId: string
      readonly listCatalogOnly?: boolean
      readonly includeCatalogList?: boolean
      readonly rootPath?: string
      readonly projectPath?: string
      readonly ispacPath?: string
      readonly configuration?: string
      readonly folderName?: string
      readonly projectName?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: BackendSsisDiffDeployResult
  }
  'ssisStudio.deployProject': {
    params: {
      readonly connectionId: string
      readonly rootPath: string
      readonly ispacPath: string
      readonly folderName: string
      readonly projectName: string
      readonly trusted: boolean
      readonly createFolderIfMissing?: boolean
    }
    result: BackendSsisDeployProjectResult
  }
  'ssisStudio.importProject': {
    params: {
      readonly source: SsisImportSource
      readonly destinationRoot: string
      readonly connectionId?: string
      readonly folderName?: string
      readonly projectName?: string
      readonly ispacPath?: string
      readonly projectNameOverride?: string
      readonly password?: string
      readonly cleanGitMode?: boolean
      readonly extractScripts?: boolean
      readonly createSolution?: boolean
    }
    result: BackendSsisImportProjectResult
  }
}
