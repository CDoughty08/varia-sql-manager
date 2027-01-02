// Shared contracts & strict zod schemas for PR 7D:
// Live SSISDB Environment Matrix (Dev | QA | Prod vs. Project.params + Typed T-SQL & Direct Sync).
// Erasable TypeScript where imported by Node scripts.
import { z } from 'zod'

export const ssisEnvMatrixLimits = {
  maxSelectedEnvironments: 8,
  maxNameChars: 128,
  maxObjectNameChars: 260,
  maxDescriptionChars: 1_024,
  maxValueChars: 4_000,
  maxSyncOperations: 256,
  maxIdChars: 256
} as const

export const ssisEnvCellStatuses = [
  'Matched',
  'OverrideActive',
  'MissingRequired',
  'TypeMismatch',
  'SensitivityMismatch',
  'UnreferencedLocalParam',
  'OrphanEnvVariable'
] as const
export type SsisEnvCellStatus = typeof ssisEnvCellStatuses[number]

export const ssisEnvSyncOpKinds = [
  'createEnvironment',
  'createVariable',
  'setVariableValue',
  'bindParameterToEnvVar',
  'setParameterLiteral'
] as const
export type SsisEnvSyncOpKind = typeof ssisEnvSyncOpKinds[number]

export interface SsisEnvSelectionInput {
  readonly folderName: string
  readonly environmentName: string
}

export interface SsisEnvMatrixLoadInput {
  readonly connectionId: string
  readonly projectId: string
  readonly folderName?: string
  readonly projectName?: string
  readonly selectedEnvironments?: readonly SsisEnvSelectionInput[]
  readonly includePackageParameters?: boolean
  readonly requestId?: string
}

export interface SsisEnvCatalogProjectView {
  readonly projectId: number
  readonly name: string
}

export interface SsisEnvCatalogFolderView {
  readonly folderId: number
  readonly name: string
  readonly projects: readonly SsisEnvCatalogProjectView[]
}

export interface SsisEnvCatalogEnvironmentView {
  readonly folderName: string
  readonly environmentId: number
  readonly environmentName: string
  readonly description?: string | null
  readonly variableCount: number
}

export interface SsisEnvMatrixColumnView {
  readonly columnId: string
  readonly folderName: string
  readonly environmentName: string
  readonly displayLabel: string
  readonly isReferenced: boolean
  readonly referenceType?: string | null
  readonly referenceId?: number | null
  readonly existsInCatalog: boolean
  readonly variableCount: number
}

export interface SsisEnvMatrixCellView {
  readonly columnId: string
  readonly folderName: string
  readonly environmentName: string
  readonly status: SsisEnvCellStatus
  readonly variableName?: string | null
  readonly variableDataType?: string | null
  readonly variableSensitive?: boolean | null
  readonly displayValue?: string | null
  /** The backend withheld the value, including when a local package is unreadable. This is not the catalog flag. */
  readonly valueMasked: boolean
  readonly isBoundReference: boolean
  readonly hasVariable: boolean
  readonly needsBinding: boolean
  readonly detail: string
}

export interface SsisEnvMatrixRowView {
  readonly rowId: string
  readonly rowKind: 'parameter' | 'orphanEnvVariable'
  readonly objectType: number
  readonly objectName: string
  readonly parameterName: string
  readonly dataType: string
  readonly isSupportedType: boolean
  readonly sensitive: boolean
  readonly required: boolean
  readonly hasLocalDefinition: boolean
  readonly hasRemoteDefinition: boolean
  readonly localDisplayValue?: string | null
  readonly deployedDesignDefaultValue?: string | null
  readonly referencedVariableName?: string | null
  readonly remoteValueType?: string | null
  readonly cells: readonly SsisEnvMatrixCellView[]
}

export interface SsisEnvMatrixSummaryView {
  readonly totalParameterRows: number
  readonly totalOrphanRows: number
  readonly matchedCells: number
  readonly overrideActiveCells: number
  readonly missingRequiredCells: number
  readonly typeMismatchCells: number
  readonly sensitivityMismatchCells: number
  readonly unreferencedLocalParamCells: number
  readonly orphanEnvVariableCells: number
}

export interface SsisEnvMatrixLoadView {
  readonly catalogAvailable: boolean
  readonly catalogDatabase: string
  readonly localProjectName: string
  readonly localLocked: boolean
  readonly authMode: string
  readonly engineEdition: number
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly catalogError?: string | null
  readonly catalogErrorCode?: string | null
  readonly folderName: string
  readonly projectName: string
  readonly projectDeployed: boolean
  readonly folders: readonly SsisEnvCatalogFolderView[]
  readonly environments: readonly SsisEnvCatalogEnvironmentView[]
  readonly columns: readonly SsisEnvMatrixColumnView[]
  readonly rows: readonly SsisEnvMatrixRowView[]
  readonly summary: SsisEnvMatrixSummaryView
  readonly warnings: readonly string[]
}

export interface SsisEnvSyncOperationInput {
  readonly kind: SsisEnvSyncOpKind
  readonly folderName: string
  readonly environmentName?: string
  readonly environmentDescription?: string
  readonly variableName?: string
  readonly dataType?: string
  readonly sensitive?: boolean
  /** Require a replacement at Apply and redact it even for a public catalog variable. */
  readonly writeOnly?: boolean
  readonly value?: string
  readonly description?: string
  readonly objectType?: 20 | 30
  readonly projectName?: string
  readonly objectName?: string
  readonly parameterName?: string
  readonly referencedVariableName?: string
}

export interface SsisEnvGenerateSyncScriptInput {
  readonly operations: readonly SsisEnvSyncOperationInput[]
  readonly catalogDatabase?: string
  readonly requestId?: string
}

export interface SsisEnvSyncRefusalView {
  readonly operationIndex: number
  readonly code: string
  readonly message: string
}

export interface SsisEnvGenerateSyncScriptView {
  readonly script: string
  readonly catalogDatabase: string
  readonly operationCount: number
  readonly sensitivePlaceholderCount: number
  readonly warnings: readonly string[]
  readonly refusals: readonly SsisEnvSyncRefusalView[]
}

export interface SsisEnvApplySyncInput {
  readonly connectionId: string
  readonly projectId: string
  readonly operations: readonly SsisEnvSyncOperationInput[]
  readonly requestId?: string
}

export interface SsisEnvApplyStepResultView {
  readonly operationIndex: number
  readonly kind: string
  readonly label: string
  readonly ok: boolean
  readonly errorCode?: string | null
  readonly errorMessage?: string | null
}

export interface SsisEnvApplySyncView {
  readonly ok: boolean
  readonly appliedCount: number
  readonly elapsedMs: number
  readonly steps: readonly SsisEnvApplyStepResultView[]
  readonly errorCode?: string | null
  readonly errorMessage?: string | null
}

const noNul = (v: string): boolean => !v.includes('\0')
const opaqueId = z.string().min(1).max(ssisEnvMatrixLimits.maxIdChars).refine(noNul, 'Must not contain NUL.')
const uuidId = z.string().uuid()
const catalogName = z.string().trim().min(1).max(ssisEnvMatrixLimits.maxNameChars).refine(noNul, 'Must not contain NUL.')
const optionalCatalogName = z.string().trim().max(ssisEnvMatrixLimits.maxNameChars).refine(noNul, 'Must not contain NUL.').optional()
const optionalObjectName = z.string().trim().min(1).max(ssisEnvMatrixLimits.maxObjectNameChars).refine(noNul, 'Must not contain NUL.').optional()
const optionalDescription = z.string().max(ssisEnvMatrixLimits.maxDescriptionChars).refine(noNul, 'Must not contain NUL.').optional()
const optionalRequestId = z.string().uuid().optional()

const envSelectionSchema = z.object({
  folderName: catalogName,
  environmentName: catalogName
}).strict()

export const ssisEnvMatrixLoadSchema = z.object({
  connectionId: uuidId,
  projectId: opaqueId,
  folderName: optionalCatalogName,
  projectName: optionalCatalogName,
  selectedEnvironments: z.array(envSelectionSchema).max(ssisEnvMatrixLimits.maxSelectedEnvironments).optional(),
  includePackageParameters: z.boolean().optional(),
  requestId: optionalRequestId
}).strict()

const syncOperationSchema = z.object({
  kind: z.enum(ssisEnvSyncOpKinds),
  folderName: catalogName,
  environmentName: catalogName.optional(),
  environmentDescription: optionalDescription,
  variableName: catalogName.optional(),
  dataType: z.string().trim().min(1).max(64).refine(noNul, 'Must not contain NUL.').optional(),
  sensitive: z.boolean().optional(),
  writeOnly: z.boolean().optional(),
  value: z.string().max(ssisEnvMatrixLimits.maxValueChars).refine(noNul, 'Must not contain NUL.').optional(),
  description: optionalDescription,
  objectType: z.union([z.literal(20), z.literal(30)]).optional(),
  projectName: catalogName.optional(),
  objectName: optionalObjectName,
  parameterName: catalogName.optional(),
  referencedVariableName: catalogName.optional()
}).strict()

export const ssisEnvGenerateSyncScriptSchema = z.object({
  operations: z.array(syncOperationSchema).min(1).max(ssisEnvMatrixLimits.maxSyncOperations),
  catalogDatabase: catalogName.optional(),
  requestId: optionalRequestId
}).strict()

export const ssisEnvApplySyncSchema = z.object({
  connectionId: uuidId,
  projectId: opaqueId,
  operations: z.array(syncOperationSchema).min(1).max(ssisEnvMatrixLimits.maxSyncOperations),
  requestId: optionalRequestId
}).strict()

// ============================================================================
// Main-Only Varia.Backend RPC Contracts (merged into SsisStudioMainMethods)
// ============================================================================

export interface SsisStudioEnvMatrixMainMethods {
  'ssisStudio.envMatrix.load': {
    params: {
      readonly connectionId: string
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly folderName?: string
      readonly projectName?: string
      readonly selectedEnvironments?: readonly SsisEnvSelectionInput[]
      readonly includePackageParameters?: boolean
    }
    result: SsisEnvMatrixLoadView
  }
  'ssisStudio.envMatrix.generateSyncScript': {
    params: {
      readonly operations: readonly SsisEnvSyncOperationInput[]
      readonly catalogDatabase?: string
    }
    result: SsisEnvGenerateSyncScriptView
  }
  'ssisStudio.envMatrix.applySync': {
    params: {
      readonly connectionId: string
      readonly trusted: boolean
      readonly operations: readonly SsisEnvSyncOperationInput[]
    }
    result: SsisEnvApplySyncView
  }
}
