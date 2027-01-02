// Shared Cross-Project Blueprints & Solution Library contracts + strict zod schemas (PR 6B).
// Erasable TypeScript where imported by Node scripts.
import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import type { SsisTargetServerVersion } from './contracts.ts'
import { ssisStudioLimits } from './contracts.ts'
import type { SsisSemanticDiffResultDto } from './diff.ts'
import {
  ssisDataFlowComponentEditSchema,
  ssisDataFlowLimits,
  ssisDataFlowPathEditSchema,
  type SsisDataFlowComponentEditDto,
  type SsisDataFlowGraphDto,
  type SsisDataFlowPathEditDto
} from './dataflow.ts'
import {
  ssisEventHandlerSchema,
  ssisExecutableSchema,
  ssisGraphLimits,
  ssisPrecedenceConstraintSchema,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisNodeGeometryDto,
  type SsisPrecedenceConstraintDto
} from './graph.ts'
import { ssisScriptKinds, type SsisScriptKind, type SsisScriptTier } from './scripts.ts'

export const ssisBlueprintKinds = ['controlFlow', 'dataFlow'] as const
export type SsisBlueprintKind = typeof ssisBlueprintKinds[number]

export const ssisLibraryInsertModes = ['linked', 'copy'] as const
export type SsisLibraryInsertMode = typeof ssisLibraryInsertModes[number]

export const ssisBlueprintUpdateStatuses = ['upToDate', 'updateAvailable', 'missingBlueprint'] as const
export type SsisBlueprintUpdateStatus = typeof ssisBlueprintUpdateStatuses[number]

export const ssisBlueprintLimits = {
  maxBlueprints: 256,
  maxNameChars: 128,
  maxDescriptionChars: 2048,
  maxVersionChars: 64,
  maxSlotNameChars: 256,
  maxSlotsPerCategory: 128,
  maxBindings: 256,
  maxSelectedIds: 512,
  maxNamePrefixChars: 64,
  maxHashChars: 128,
  maxInstanceIdChars: 256
} as const

export interface SsisBlueprintConnectionSlot {
  readonly name: string
  readonly originalId?: string | null
  readonly originalRefId?: string | null
  readonly creationName?: string | null
  readonly required: boolean
  readonly description?: string | null
}

export interface SsisBlueprintParameterSlot {
  readonly name: string
  readonly originalRef?: string | null
  readonly dataType?: string | null
  readonly required: boolean
  readonly defaultValue?: string | null
  readonly description?: string | null
}

export interface SsisBlueprintVariableSlot {
  readonly name: string
  readonly originalRef?: string | null
  readonly dataType?: string | null
  readonly required: boolean
  readonly defaultValue?: string | null
  readonly description?: string | null
}

export interface SsisBlueprintInputColumnSlot {
  readonly name: string
  readonly originalLineageId?: string | null
  readonly dataType?: string | null
  readonly length?: number | null
  readonly precision?: number | null
  readonly scale?: number | null
  readonly codePage?: number | null
  readonly required: boolean
  readonly description?: string | null
}

export interface SsisBlueprintSlots {
  readonly connections: readonly SsisBlueprintConnectionSlot[]
  readonly parameters: readonly SsisBlueprintParameterSlot[]
  readonly variables: readonly SsisBlueprintVariableSlot[]
  readonly inputColumns: readonly SsisBlueprintInputColumnSlot[]
}

export interface SsisBlueprintScriptRef {
  readonly targetKey: string
  readonly kind: SsisScriptKind
  readonly sharedSourcePath?: string | null
  readonly embeddedFolder?: string | null
  readonly originalVstaProjectName?: string | null
  readonly tier: SsisScriptTier
}

export interface SsisBlueprintSummaryView {
  readonly name: string
  readonly relativePath: string
  readonly description: string
  readonly kind: SsisBlueprintKind
  readonly version: string
  readonly nodeCount: number
  readonly edgeCount: number
  readonly slots: SsisBlueprintSlots
  readonly scripts: readonly SsisBlueprintScriptRef[]
  readonly contentHash?: string | null
}

export interface SsisBlueprintInstanceRefView {
  readonly blueprintName: string
  readonly blueprintVersion: string
  readonly kind: SsisBlueprintKind
  readonly slotBindings: Readonly<Record<string, string>>
  readonly memberIds: readonly string[]
  readonly contentHash?: string | null
  readonly instanceSnapshotHash?: string | null
  readonly namePrefix?: string | null
}

export interface SsisBlueprintListResult {
  readonly blueprints: readonly SsisBlueprintSummaryView[]
}

export interface SsisBlueprintGetResult {
  readonly blueprint: SsisBlueprintSummaryView
  readonly layoutNodes: Readonly<Record<string, SsisNodeGeometryDto>>
}

export interface SsisBlueprintSaveInput {
  readonly packageId: string
  readonly kind: SsisBlueprintKind
  readonly name: string
  readonly description?: string
  readonly version?: string
  readonly selectedIds: readonly string[]
  readonly taskId?: string
  readonly executables?: readonly SsisExecutableDto[]
  readonly precedenceConstraints?: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers?: readonly SsisEventHandlerDto[]
  readonly components?: readonly SsisDataFlowComponentEditDto[]
  readonly paths?: readonly SsisDataFlowPathEditDto[]
}

export interface SsisBlueprintSaveResult {
  readonly saved: boolean
  readonly blueprint: SsisBlueprintSummaryView
}

export interface SsisBlueprintConnectionBindingInput {
  readonly connectionManagerId: string
  readonly connectionManagerRefId: string
}

export interface SsisBlueprintInputColumnBindingInput {
  readonly upstreamComponentId: string
  readonly upstreamOutputId: string
  readonly lineageId: string
  readonly columnName: string
  readonly dataType?: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
}

export interface SsisBlueprintInstantiateInput {
  readonly packageId: string
  readonly blueprintName: string
  readonly dropX: number
  readonly dropY: number
  readonly targetContainerId?: string
  readonly taskId?: string
  readonly namePrefix?: string
  readonly connectionBindings?: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
  readonly parameterBindings?: Readonly<Record<string, string>>
  readonly variableBindings?: Readonly<Record<string, string>>
  readonly inputColumnBindings?: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
  readonly executables?: readonly SsisExecutableDto[]
  readonly precedenceConstraints?: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers?: readonly SsisEventHandlerDto[]
  readonly components?: readonly SsisDataFlowComponentEditDto[]
  readonly paths?: readonly SsisDataFlowPathEditDto[]
}

export interface SsisBlueprintInstantiateResult {
  readonly kind: SsisBlueprintKind
  readonly instanceId: string
  readonly instanceRef: SsisBlueprintInstanceRefView
  readonly addedExecutables?: readonly SsisExecutableDto[] | null
  readonly addedConstraints?: readonly SsisPrecedenceConstraintDto[] | null
  readonly addedLayoutNodes: Readonly<Record<string, SsisNodeGeometryDto>>
  readonly dataFlow?: SsisDataFlowGraphDto | null
  readonly linkedScriptTargetIds: readonly string[]
}

export interface SsisBlueprintDeleteInput {
  readonly name: string
  readonly solutionId?: string
}

export interface SsisBlueprintDeleteResult {
  readonly deleted: boolean
}

export interface SsisInsertSharedScriptInput {
  readonly packageId: string
  readonly kind: SsisScriptKind
  readonly sharedSourcePath: string
  readonly mode: SsisLibraryInsertMode
  readonly displayName?: string
  readonly targetPrefix?: string
}

export interface SsisInsertSharedScriptResult {
  readonly kind: SsisScriptKind
  readonly mode: SsisLibraryInsertMode
  readonly isLinked: boolean
  readonly targetId: string
  readonly dtsId: string
  readonly displayName: string
  readonly vstaProjectName: string
  readonly sourcePath: string
  readonly tier: SsisScriptTier
  readonly objectDataXml?: string | null
}

// ============================================================================
// Opt-in Blueprint Update Check, Semantic Diff Preview & Re-Apply (PR 8D)
// ============================================================================

export interface SsisBlueprintInstanceUpdateView {
  readonly packageId: string
  readonly packageName: string
  readonly projectId?: string | null
  readonly instanceId: string
  readonly blueprintName: string
  readonly kind: SsisBlueprintKind
  readonly status: SsisBlueprintUpdateStatus
  readonly installedVersion: string
  readonly latestVersion?: string | null
  readonly installedContentHash?: string | null
  readonly latestContentHash?: string | null
  readonly hasLocalEdits: boolean
  readonly namePrefix?: string | null
  readonly slotBindings: Readonly<Record<string, string>>
  readonly memberIds: readonly string[]
  readonly missingRequiredSlots: SsisBlueprintSlots
  readonly latestSlots?: SsisBlueprintSlots | null
}

export interface SsisBlueprintCheckUpdatesInput {
  readonly packageId?: string
  readonly blueprintName?: string
  readonly solutionId?: string
}

export interface SsisBlueprintCheckUpdatesResult {
  readonly instances: readonly SsisBlueprintInstanceUpdateView[]
}

export interface SsisBlueprintPreviewReapplyInput {
  readonly packageId: string
  readonly instanceId: string
  readonly namePrefixOverride?: string
  readonly connectionBindingOverrides?: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
  readonly parameterBindingOverrides?: Readonly<Record<string, string>>
  readonly variableBindingOverrides?: Readonly<Record<string, string>>
  readonly inputColumnBindingOverrides?: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
}

export interface SsisBlueprintPreviewReapplyResult {
  readonly instanceId: string
  readonly blueprintName: string
  readonly kind: SsisBlueprintKind
  readonly installedVersion: string
  readonly latestVersion: string
  readonly hasLocalEdits: boolean
  readonly canApply: boolean
  readonly warnings: readonly string[]
  readonly missingRequiredSlots: SsisBlueprintSlots
  readonly preservedSlotBindings: Readonly<Record<string, string>>
  readonly semanticDiff: SsisSemanticDiffResultDto
  readonly updatedMemberIds: readonly string[]
  readonly updatedContentHash: string
  readonly updatedInstanceSnapshotHash: string
}

export interface SsisBlueprintReapplyInput extends SsisBlueprintPreviewReapplyInput {
  readonly cleanGitMode?: boolean
}

export interface SsisBlueprintReapplyResult {
  readonly applied: boolean
  readonly instanceId: string
  readonly blueprintName: string
  readonly kind: SsisBlueprintKind
  readonly previousVersion: string
  readonly appliedVersion: string
  readonly hasLocalEdits: boolean
  readonly warnings: readonly string[]
  readonly slotBindings: Readonly<Record<string, string>>
  readonly memberIds: readonly string[]
  readonly contentHash: string
  readonly instanceSnapshotHash: string
  readonly executableCount: number
  readonly semanticDiff: SsisSemanticDiffResultDto
}

// ============================================================================
// Drag-and-drop payload helpers (Solution Library Toolbox)
// ============================================================================

export interface SsisSharedScriptDragPayload {
  readonly name: string
  readonly sourcePath: string
  readonly kind: SsisScriptKind
  readonly tier: SsisScriptTier
  readonly mode: SsisLibraryInsertMode
}

export interface SsisBlueprintDragPayload {
  readonly name: string
  readonly kind: SsisBlueprintKind
  readonly version: string
}

export function parseSharedScriptDragPayload(raw: string): SsisSharedScriptDragPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SsisSharedScriptDragPayload>
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) return null
    if (typeof parsed.sourcePath !== 'string' || !parsed.sourcePath.trim()) return null
    if (parsed.kind !== 'scriptTask' && parsed.kind !== 'scriptComponent') return null
    const mode: SsisLibraryInsertMode = parsed.mode === 'copy' ? 'copy' : 'linked'
    const tier: SsisScriptTier = parsed.tier === 'tierB' ? 'tierB' : 'tierA'
    return {
      name: parsed.name,
      sourcePath: parsed.sourcePath,
      kind: parsed.kind,
      tier,
      mode
    }
  } catch {
    return null
  }
}

export function parseBlueprintDragPayload(raw: string): SsisBlueprintDragPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SsisBlueprintDragPayload>
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) return null
    if (parsed.kind !== 'controlFlow' && parsed.kind !== 'dataFlow') return null
    return {
      name: parsed.name,
      kind: parsed.kind,
      version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version : '1.0.0'
    }
  } catch {
    return null
  }
}

// ============================================================================
// Main-only Varia.Backend RPC shapes (dedicated ssisStudio lane)
// ============================================================================

export interface SsisStudioBlueprintsMainMethods {
  'ssisStudio.blueprints.list': {
    params: { readonly rootPath: string }
    result: SsisBlueprintListResult
  }
  'ssisStudio.blueprints.get': {
    params: { readonly rootPath: string; readonly name: string }
    result: SsisBlueprintGetResult
  }
  'ssisStudio.blueprints.save': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly kind: SsisBlueprintKind
      readonly name: string
      readonly selectedIds: readonly string[]
      readonly description?: string
      readonly version?: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly taskId?: string
      readonly executables?: readonly SsisExecutableDto[]
      readonly precedenceConstraints?: readonly SsisPrecedenceConstraintDto[]
      readonly eventHandlers?: readonly SsisEventHandlerDto[]
      readonly components?: readonly SsisDataFlowComponentEditDto[]
      readonly paths?: readonly SsisDataFlowPathEditDto[]
    }
    result: SsisBlueprintSaveResult
  }
  'ssisStudio.blueprints.instantiate': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly blueprintName: string
      readonly dropX: number
      readonly dropY: number
      readonly targetContainerId?: string
      readonly taskId?: string
      readonly namePrefix?: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly connectionBindings?: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
      readonly parameterBindings?: Readonly<Record<string, string>>
      readonly variableBindings?: Readonly<Record<string, string>>
      readonly inputColumnBindings?: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
      readonly executables?: readonly SsisExecutableDto[]
      readonly precedenceConstraints?: readonly SsisPrecedenceConstraintDto[]
      readonly eventHandlers?: readonly SsisEventHandlerDto[]
      readonly components?: readonly SsisDataFlowComponentEditDto[]
      readonly paths?: readonly SsisDataFlowPathEditDto[]
    }
    result: SsisBlueprintInstantiateResult
  }
  'ssisStudio.blueprints.delete': {
    params: { readonly rootPath: string; readonly name: string }
    result: SsisBlueprintDeleteResult
  }
  'ssisStudio.blueprints.insertSharedScript': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly kind: SsisScriptKind
      readonly sharedSourcePath: string
      readonly mode: SsisLibraryInsertMode
      readonly displayName?: string
      readonly targetPrefix?: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: SsisInsertSharedScriptResult
  }
  'ssisStudio.blueprints.checkUpdates': {
    params: {
      readonly rootPath: string
      readonly packages?: readonly {
        readonly packageId: string
        readonly packageName: string
        readonly packagePath: string
        readonly projectId?: string
        readonly projectKey?: string
        readonly projectPath?: string
      }[]
      readonly packagePath?: string
      readonly blueprintName?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
    }
    result: SsisBlueprintCheckUpdatesResult
  }
  'ssisStudio.blueprints.previewReapply': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly instanceId: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly namePrefixOverride?: string
      readonly connectionBindingOverrides?: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
      readonly parameterBindingOverrides?: Readonly<Record<string, string>>
      readonly variableBindingOverrides?: Readonly<Record<string, string>>
      readonly inputColumnBindingOverrides?: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
    }
    result: SsisBlueprintPreviewReapplyResult
  }
  'ssisStudio.blueprints.reapply': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly instanceId: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly namePrefixOverride?: string
      readonly cleanGitMode?: boolean
      readonly connectionBindingOverrides?: Readonly<Record<string, SsisBlueprintConnectionBindingInput>>
      readonly parameterBindingOverrides?: Readonly<Record<string, string>>
      readonly variableBindingOverrides?: Readonly<Record<string, string>>
      readonly inputColumnBindingOverrides?: Readonly<Record<string, SsisBlueprintInputColumnBindingInput>>
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisBlueprintReapplyResult
  }
}

// ============================================================================
// Strict renderer-to-main Zod validation schemas
// ============================================================================

const opaqueIdSchema = z.string().trim().min(1).max(ssisStudioLimits.maxNameChars)
const blueprintNameSchema = z.string().trim().min(1).max(ssisBlueprintLimits.maxNameChars)

export const ssisBlueprintListSchema = z.object({
  solutionId: opaqueIdSchema.optional()
}).strict()

export const ssisBlueprintGetSchema = z.object({
  name: blueprintNameSchema,
  solutionId: opaqueIdSchema.optional()
}).strict()

export const ssisBlueprintDeleteSchema = z.object({
  name: blueprintNameSchema,
  solutionId: opaqueIdSchema.optional()
}).strict()

export const ssisBlueprintSaveSchema = z.object({
  packageId: opaqueIdSchema,
  kind: z.enum(ssisBlueprintKinds),
  name: blueprintNameSchema,
  description: z.string().max(ssisBlueprintLimits.maxDescriptionChars).optional(),
  version: z.string().trim().min(1).max(ssisBlueprintLimits.maxVersionChars).optional(),
  selectedIds: z.array(z.string().trim().min(1).max(ssisGraphLimits.maxRefIdChars)).min(1).max(ssisBlueprintLimits.maxSelectedIds),
  taskId: z.string().trim().min(1).max(ssisDataFlowLimits.maxRefIdChars).optional(),
  executables: z.array(ssisExecutableSchema).max(ssisGraphLimits.maxExecutables).optional(),
  precedenceConstraints: z.array(ssisPrecedenceConstraintSchema).max(ssisGraphLimits.maxConstraints).optional(),
  eventHandlers: z.array(ssisEventHandlerSchema).max(ssisGraphLimits.maxEventHandlers).optional(),
  components: z.array(ssisDataFlowComponentEditSchema).max(ssisDataFlowLimits.maxComponents).optional(),
  paths: z.array(ssisDataFlowPathEditSchema).max(ssisDataFlowLimits.maxPaths).optional()
}).strict()

const connectionBindingSchema = z.object({
  connectionManagerId: z.string().trim().min(1).max(ssisGraphLimits.maxRefIdChars),
  connectionManagerRefId: z.string().trim().min(1).max(ssisGraphLimits.maxRefIdChars)
}).strict()

const inputColumnBindingSchema = z.object({
  upstreamComponentId: z.string().max(ssisDataFlowLimits.maxRefIdChars),
  upstreamOutputId: z.string().max(ssisDataFlowLimits.maxRefIdChars),
  lineageId: z.string().trim().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  columnName: z.string().trim().min(1).max(ssisDataFlowLimits.maxNameChars),
  dataType: z.string().max(ssisDataFlowLimits.maxNameChars).optional(),
  length: z.number().int().min(0).max(2_147_483_647).optional(),
  precision: z.number().int().min(0).max(255).optional(),
  scale: z.number().int().min(0).max(255).optional(),
  codePage: z.number().int().min(0).max(65535).optional()
}).strict()

export const ssisBlueprintInstantiateSchema = z.object({
  packageId: opaqueIdSchema,
  blueprintName: blueprintNameSchema,
  dropX: z.number().finite().min(-100_000).max(100_000),
  dropY: z.number().finite().min(-100_000).max(100_000),
  targetContainerId: z.string().trim().min(1).max(ssisGraphLimits.maxRefIdChars).optional(),
  taskId: z.string().trim().min(1).max(ssisDataFlowLimits.maxRefIdChars).optional(),
  namePrefix: z.string().max(ssisBlueprintLimits.maxNamePrefixChars).optional(),
  connectionBindings: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), connectionBindingSchema), ssisBlueprintLimits.maxBindings).optional(),
  parameterBindings: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), z.string().max(ssisGraphLimits.maxRefIdChars)), ssisBlueprintLimits.maxBindings).optional(),
  variableBindings: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), z.string().max(ssisGraphLimits.maxRefIdChars)), ssisBlueprintLimits.maxBindings).optional(),
  inputColumnBindings: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), inputColumnBindingSchema), ssisBlueprintLimits.maxBindings).optional(),
  executables: z.array(ssisExecutableSchema).max(ssisGraphLimits.maxExecutables).optional(),
  precedenceConstraints: z.array(ssisPrecedenceConstraintSchema).max(ssisGraphLimits.maxConstraints).optional(),
  eventHandlers: z.array(ssisEventHandlerSchema).max(ssisGraphLimits.maxEventHandlers).optional(),
  components: z.array(ssisDataFlowComponentEditSchema).max(ssisDataFlowLimits.maxComponents).optional(),
  paths: z.array(ssisDataFlowPathEditSchema).max(ssisDataFlowLimits.maxPaths).optional()
}).strict()

export const ssisInsertSharedScriptSchema = z.object({
  packageId: opaqueIdSchema,
  kind: z.enum(ssisScriptKinds),
  sharedSourcePath: z.string().trim().min(1).max(ssisStudioLimits.maxPathChars),
  mode: z.enum(ssisLibraryInsertModes),
  displayName: z.string().max(ssisGraphLimits.maxNameChars).optional(),
  targetPrefix: z.string().max(ssisGraphLimits.maxRefIdChars).optional()
}).strict()

export const ssisBlueprintCheckUpdatesSchema = z.object({
  packageId: opaqueIdSchema.optional(),
  blueprintName: blueprintNameSchema.optional(),
  solutionId: opaqueIdSchema.optional()
}).strict()

const reapplyBindingOverridesShape = {
  packageId: opaqueIdSchema,
  instanceId: z.string().trim().min(1).max(ssisBlueprintLimits.maxInstanceIdChars),
  namePrefixOverride: z.string().max(ssisBlueprintLimits.maxNamePrefixChars).optional(),
  connectionBindingOverrides: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), connectionBindingSchema), ssisBlueprintLimits.maxBindings).optional(),
  parameterBindingOverrides: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), z.string().max(ssisGraphLimits.maxRefIdChars)), ssisBlueprintLimits.maxBindings).optional(),
  variableBindingOverrides: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), z.string().max(ssisGraphLimits.maxRefIdChars)), ssisBlueprintLimits.maxBindings).optional(),
  inputColumnBindingOverrides: boundedRecord(z.record(z.string().min(1).max(ssisBlueprintLimits.maxSlotNameChars), inputColumnBindingSchema), ssisBlueprintLimits.maxBindings).optional()
}

export const ssisBlueprintPreviewReapplySchema = z.object(reapplyBindingOverridesShape).strict()

export const ssisBlueprintReapplySchema = z.object({
  ...reapplyBindingOverridesShape,
  cleanGitMode: z.boolean().optional()
}).strict()
