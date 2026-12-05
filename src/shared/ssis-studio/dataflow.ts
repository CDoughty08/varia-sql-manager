// Shared Data Flow graph, Column Lineage & Metadata Refresh contracts, Toolbox definitions, and strict zod schemas (PR 3B).
// Erasable TypeScript where imported by Node scripts.

import { z } from 'zod'
import type { SvgIconId } from '../icons.ts'
import type { SsisProtectionLevel } from './contracts.ts'
import { ssisCanvasLayoutSchema, type SsisCanvasLayoutDto, type SsisLayoutSidecarDto } from './graph.ts'

export const ssisDataFlowRoles = ['Source', 'Transform', 'Destination'] as const
export type SsisDataFlowRole = typeof ssisDataFlowRoles[number]

export const ssisDataFlowComponentKinds = [
  'OleDbSource',
  'FlatFileSource',
  'AdoNetSource',
  'ExcelSource',
  'XmlSource',
  'ODataSource',
  'CustomSource',
  'DerivedColumn',
  'Lookup',
  'ConditionalSplit',
  'Aggregate',
  'MergeJoin',
  'Sort',
  'UnionAll',
  'DataConversion',
  'Multicast',
  'RowCount',
  'CopyColumn',
  'ScriptComponent',
  'SlowlyChangingDimension',
  'OleDbDestination',
  'FlatFileDestination',
  'AdoNetDestination',
  'ExcelDestination',
  'SqlServerDestination',
  'RecordsetDestination',
  'CustomDestination',
  'Other'
] as const
export type SsisDataFlowComponentKind = typeof ssisDataFlowComponentKinds[number]

export const ssisDataFlowLimits = {
  maxComponents: 512,
  maxPaths: 1024,
  maxColumnsPerComponent: 1024,
  maxNameChars: 260,
  maxRefIdChars: 1024,
  maxDescriptionChars: 4096,
  maxSqlCommandChars: 262_144,
  maxObjectNameChars: 260,
  maxPathChars: 4096,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 60
} as const

export interface SsisDataFlowEndpointDto {
  readonly id: string
  readonly refId: string
  readonly name: string
  readonly isErrorOut: boolean
  readonly synchronousInputId?: string
  readonly columnCount: number
}

export interface SsisDataFlowColumnDto {
  readonly lineageId: string
  readonly name: string
  readonly cachedName?: string
  readonly dataType?: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
  readonly formattedType: string
  readonly componentId: string
  readonly componentName: string
  readonly originComponentId: string
  readonly originComponentName: string
  readonly expression?: string
  readonly usageType?: string
  readonly isErrorColumn: boolean
  readonly isRenamed: boolean
  readonly originalName?: string
  readonly hasBrokenLineage: boolean
}

export interface SsisDataFlowComponentDto {
  readonly id: string
  readonly refId: string
  readonly name: string
  readonly componentClassId: string
  readonly kind: SsisDataFlowComponentKind
  readonly role: SsisDataFlowRole
  readonly displayLabel: string
  readonly description?: string
  readonly connectionManagerRef?: string
  readonly sqlCommand?: string
  readonly openRowset?: string
  readonly inputs: readonly SsisDataFlowEndpointDto[]
  readonly outputs: readonly SsisDataFlowEndpointDto[]
  readonly columns: readonly SsisDataFlowColumnDto[]
}

export interface SsisDataFlowPathDto {
  readonly id: string
  readonly refId: string
  readonly name: string
  readonly startId: string
  readonly endId: string
  readonly sourceComponentId: string
  readonly sourceOutputId: string
  readonly sourceOutputName: string
  readonly targetComponentId: string
  readonly targetInputId: string
  readonly targetInputName: string
  readonly isErrorOutput: boolean
  readonly conditionExpression?: string
  readonly carriedLineageIds: readonly string[]
}

export interface SsisDataFlowDiagnosticDto {
  readonly code: string
  readonly severity: 'info' | 'warning' | 'error'
  readonly message: string
  readonly componentId?: string
  readonly pathId?: string
  readonly lineageId?: string
  readonly columnName?: string
}

export interface SsisLineageHopDto {
  readonly componentId: string
  readonly componentName: string
  readonly componentRole: SsisDataFlowRole
  readonly componentKind: SsisDataFlowComponentKind
  readonly hopKind: 'origin' | 'passthrough' | 'transform' | 'rename' | 'typeChange' | 'errorBranch' | 'destination'
  readonly direction: 'upstream' | 'selected' | 'downstream'
  readonly lineageId: string
  readonly columnName: string
  readonly previousColumnName?: string
  readonly dataType: string
  readonly previousDataType?: string
  readonly expression?: string
  readonly isErrorBranch: boolean
  readonly externalColumnName?: string
  readonly note?: string
}

export interface SsisColumnTraceDto {
  readonly lineageId: string
  readonly columnName: string
  readonly formattedType: string
  readonly originComponentId: string
  readonly originComponentName: string
  readonly upstreamComponentIds: readonly string[]
  readonly downstreamComponentIds: readonly string[]
  readonly highlightedComponentIds: readonly string[]
  readonly highlightedPathIds: readonly string[]
  readonly errorBranchPathIds: readonly string[]
  readonly highlightedLineageIds: readonly string[]
  readonly hops: readonly SsisLineageHopDto[]
  readonly diagnostics: readonly SsisDataFlowDiagnosticDto[]
}

export interface SsisDataFlowGraphDto {
  readonly packageId: string
  readonly projectId?: string
  readonly packageName: string
  readonly taskId: string
  readonly taskRefId: string
  readonly taskName: string
  readonly protectionLevel: SsisProtectionLevel
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly paths: readonly SsisDataFlowPathDto[]
  readonly tracesByLineageId: Readonly<Record<string, SsisColumnTraceDto>>
  readonly diagnostics: readonly SsisDataFlowDiagnosticDto[]
  readonly hasCycles: boolean
  readonly cycleComponentIds: readonly string[]
  readonly taskLayout: SsisCanvasLayoutDto
  readonly layout: SsisLayoutSidecarDto
}

export interface SsisDataFlowColumnEditDto {
  readonly name: string
  readonly lineageId?: string
  readonly dataType?: string
  readonly length?: number
  readonly precision?: number
  readonly scale?: number
  readonly codePage?: number
}

export interface SsisDataFlowComponentEditDto {
  readonly id: string
  readonly name: string
  readonly componentClassId: string
  readonly refId?: string
  readonly description?: string
  readonly outputColumns?: readonly SsisDataFlowColumnEditDto[]
}

export interface SsisDataFlowPathEditDto {
  readonly id: string
  readonly startId: string
  readonly endId: string
  readonly refId?: string
  readonly name?: string
}

export interface SsisLoadDataFlowInput {
  readonly packageId: string
  readonly taskId: string
  readonly requestId?: string
}

export interface SsisSaveDataFlowInput {
  readonly packageId: string
  readonly taskId: string
  readonly components: readonly SsisDataFlowComponentEditDto[]
  readonly paths: readonly SsisDataFlowPathEditDto[]
  readonly taskLayout?: SsisCanvasLayoutDto
  readonly cleanGitMode?: boolean
  readonly requestId?: string
}

export interface SsisSaveDataFlowResult {
  readonly saved: boolean
  readonly layoutSaved: boolean
  readonly componentCount: number
  readonly dataFlow: SsisDataFlowGraphDto
}

export interface SsisRefreshMetadataInput {
  readonly packageId: string
  readonly taskId: string
  readonly componentId?: string
  readonly connectionId?: string
  readonly database?: string
  readonly sqlCommand?: string
  readonly tableName?: string
  readonly flatFilePath?: string
  readonly flatFileDelimiter?: string
  readonly flatFileHasHeader?: boolean
  readonly timeoutSeconds?: number
  readonly persistToDisk?: boolean
  readonly preferHost?: boolean
  readonly requestId?: string
}

export interface SsisRefreshMetadataResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed' | 'untrusted' | 'unsupported'
  readonly engine: 'ssishost' | 'sp_describe_first_result_set' | 'flatfile' | 'none'
  readonly elapsedMs: number
  readonly componentId: string
  readonly componentName: string
  readonly updatedColumnCount: number
  readonly savedToDisk: boolean
  readonly message: string
  readonly warnings: readonly string[]
  readonly dataFlow?: SsisDataFlowGraphDto
  readonly code?: string
}

// ============================================================================
// Data Flow Toolbox Catalog
// ============================================================================

export type SsisDataFlowToolboxCategory = 'Sources' | 'Transforms' | 'Destinations'

export interface SsisDataFlowToolboxItem {
  readonly kind: SsisDataFlowComponentKind
  readonly role: SsisDataFlowRole
  readonly category: SsisDataFlowToolboxCategory
  readonly label: string
  readonly defaultName: string
  readonly description: string
  readonly componentClassId: string
  readonly icon: SvgIconId
  readonly accent: 'blue' | 'accent' | 'warning' | 'purple' | 'teal' | 'success' | 'muted'
}

export const ssisDataFlowToolbox: readonly SsisDataFlowToolboxItem[] = [
  // Sources
  {
    kind: 'OleDbSource',
    role: 'Source',
    category: 'Sources',
    label: 'OLE DB Source',
    defaultName: 'OLE DB Source',
    description: 'Read rows from a SQL Server table or query',
    componentClassId: 'Microsoft.OLEDBSource',
    icon: 'database',
    accent: 'blue'
  },
  {
    kind: 'FlatFileSource',
    role: 'Source',
    category: 'Sources',
    label: 'Flat File Source',
    defaultName: 'Flat File Source',
    description: 'Read delimited or fixed-width text files',
    componentClassId: 'Microsoft.FlatFileSource',
    icon: 'table',
    accent: 'blue'
  },
  {
    kind: 'AdoNetSource',
    role: 'Source',
    category: 'Sources',
    label: 'ADO.NET Source',
    defaultName: 'ADO.NET Source',
    description: 'Read rows via managed ADO.NET provider',
    componentClassId: 'Microsoft.ADONETSource',
    icon: 'database',
    accent: 'blue'
  },
  // Transforms
  {
    kind: 'DerivedColumn',
    role: 'Transform',
    category: 'Transforms',
    label: 'Derived Column',
    defaultName: 'Derived Column',
    description: 'Create or replace columns via expressions',
    componentClassId: 'Microsoft.DerivedColumn',
    icon: 'ssis-expression',
    accent: 'accent'
  },
  {
    kind: 'Lookup',
    role: 'Transform',
    category: 'Transforms',
    label: 'Lookup',
    defaultName: 'Lookup',
    description: 'Enrich rows by joining a reference dataset',
    componentClassId: 'Microsoft.Lookup',
    icon: 'plan-filter',
    accent: 'warning'
  },
  {
    kind: 'ConditionalSplit',
    role: 'Transform',
    category: 'Transforms',
    label: 'Conditional Split',
    defaultName: 'Conditional Split',
    description: 'Route rows to outputs using expressions',
    componentClassId: 'Microsoft.ConditionalSplit',
    icon: 'plan-parallel',
    accent: 'teal'
  },
  {
    kind: 'DataConversion',
    role: 'Transform',
    category: 'Transforms',
    label: 'Data Conversion',
    defaultName: 'Data Conversion',
    description: 'Cast column types, lengths, and code pages',
    componentClassId: 'Microsoft.DataConvert',
    icon: 'plan-compute',
    accent: 'accent'
  },
  {
    kind: 'Aggregate',
    role: 'Transform',
    category: 'Transforms',
    label: 'Aggregate',
    defaultName: 'Aggregate',
    description: 'Group and aggregate rows (SUM, COUNT, AVG)',
    componentClassId: 'Microsoft.Aggregate',
    icon: 'plan-aggregate',
    accent: 'warning'
  },
  {
    kind: 'MergeJoin',
    role: 'Transform',
    category: 'Transforms',
    label: 'Merge Join',
    defaultName: 'Merge Join',
    description: 'Join two sorted inputs (Inner, Left, Full)',
    componentClassId: 'Microsoft.MergeJoin',
    icon: 'plan-join',
    accent: 'teal'
  },
  {
    kind: 'Sort',
    role: 'Transform',
    category: 'Transforms',
    label: 'Sort',
    defaultName: 'Sort',
    description: 'Sort rows and optionally remove duplicates',
    componentClassId: 'Microsoft.Sort',
    icon: 'plan-sort',
    accent: 'muted'
  },
  {
    kind: 'UnionAll',
    role: 'Transform',
    category: 'Transforms',
    label: 'Union All',
    defaultName: 'Union All',
    description: 'Combine multiple inputs into a single output',
    componentClassId: 'Microsoft.UnionAll',
    icon: 'plan-parallel',
    accent: 'teal'
  },
  {
    kind: 'Multicast',
    role: 'Transform',
    category: 'Transforms',
    label: 'Multicast',
    defaultName: 'Multicast',
    description: 'Broadcast every row to multiple outputs',
    componentClassId: 'Microsoft.Multicast',
    icon: 'ssis-dataflow',
    accent: 'teal'
  },
  {
    kind: 'ScriptComponent',
    role: 'Transform',
    category: 'Transforms',
    label: 'Script Component',
    defaultName: 'Script Component',
    description: 'Transform rows using custom C# logic',
    componentClassId: 'Microsoft.ScriptComponent',
    icon: 'ssis-script',
    accent: 'purple'
  },
  // Destinations
  {
    kind: 'OleDbDestination',
    role: 'Destination',
    category: 'Destinations',
    label: 'OLE DB Destination',
    defaultName: 'OLE DB Destination',
    description: 'Bulk-load rows into a SQL Server table',
    componentClassId: 'Microsoft.OLEDBDestination',
    icon: 'database',
    accent: 'success'
  },
  {
    kind: 'FlatFileDestination',
    role: 'Destination',
    category: 'Destinations',
    label: 'Flat File Destination',
    defaultName: 'Flat File Destination',
    description: 'Write data or error rows to a delimited file',
    componentClassId: 'Microsoft.FlatFileDestination',
    icon: 'table',
    accent: 'success'
  },
  {
    kind: 'AdoNetDestination',
    role: 'Destination',
    category: 'Destinations',
    label: 'ADO.NET Destination',
    defaultName: 'ADO.NET Destination',
    description: 'Load rows via managed ADO.NET provider',
    componentClassId: 'Microsoft.ADONETDestination',
    icon: 'database',
    accent: 'success'
  }
] as const

export function dataFlowToolboxItemForKind(
  kind: SsisDataFlowComponentKind,
  role: SsisDataFlowRole = 'Transform'
): SsisDataFlowToolboxItem {
  return ssisDataFlowToolbox.find(item => item.kind === kind) ?? {
    kind: 'Other',
    role,
    category: role === 'Source' ? 'Sources' : role === 'Destination' ? 'Destinations' : 'Transforms',
    label: role === 'Source' ? 'Source' : role === 'Destination' ? 'Destination' : 'Transform',
    defaultName: 'Component',
    description: 'Custom or third-party Data Flow component',
    componentClassId: 'Microsoft.Component',
    icon: 'ssis-dataflow',
    accent: role === 'Source' ? 'blue' : role === 'Destination' ? 'success' : 'accent'
  }
}

// ============================================================================
// Main-Only Varia.Backend RPC Contracts (merged into SsisStudioMainMethods)
// ============================================================================

export interface BackendSsisLoadDataFlowResult {
  readonly packageName: string
  readonly taskId: string
  readonly taskRefId: string
  readonly taskName: string
  readonly protectionLevel: SsisProtectionLevel
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly paths: readonly SsisDataFlowPathDto[]
  readonly tracesByLineageId: Readonly<Record<string, SsisColumnTraceDto>>
  readonly diagnostics: readonly SsisDataFlowDiagnosticDto[]
  readonly hasCycles: boolean
  readonly cycleComponentIds: readonly string[]
  readonly taskLayout: SsisCanvasLayoutDto
  readonly layout: SsisLayoutSidecarDto
}

export interface BackendSsisRefreshMetadataResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed' | 'untrusted' | 'unsupported'
  readonly engine: 'ssishost' | 'sp_describe_first_result_set' | 'flatfile' | 'none'
  readonly elapsedMs: number
  readonly componentId: string
  readonly componentName: string
  readonly updatedColumnCount: number
  readonly savedToDisk: boolean
  readonly message: string
  readonly warnings: readonly string[]
  readonly dataFlow?: BackendSsisLoadDataFlowResult
  readonly code?: string
}

export interface SsisStudioDataFlowMainMethods {
  'ssisStudio.loadDataFlow': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly taskId: string
    }
    result: BackendSsisLoadDataFlowResult
  }
  'ssisStudio.saveDataFlow': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly taskId: string
      readonly components: readonly SsisDataFlowComponentEditDto[]
      readonly paths: readonly SsisDataFlowPathEditDto[]
      readonly taskLayout?: SsisCanvasLayoutDto
      readonly cleanGitMode?: boolean
    }
    result: {
      readonly saved: boolean
      readonly layoutSaved: boolean
      readonly componentCount: number
      readonly dataFlow: BackendSsisLoadDataFlowResult
    }
  }
  'ssisStudio.refreshMetadata': {
    params: {
      readonly rootPath: string
      readonly packagePath: string
      readonly taskId: string
      readonly trusted: boolean
      readonly componentId?: string
      readonly projectPath?: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly connectionId?: string
      readonly database?: string
      readonly sqlCommand?: string
      readonly tableName?: string
      readonly flatFilePath?: string
      readonly flatFileDelimiter?: string
      readonly flatFileHasHeader?: boolean
      readonly timeoutSeconds?: number
      readonly persistToDisk?: boolean
      readonly hostRefreshedColumns?: readonly SsisDataFlowColumnEditDto[]
    }
    result: BackendSsisRefreshMetadataResult
  }
}

// ============================================================================
// Strict Zod Schemas for Renderer -> Main Data Flow IPC (opaque IDs only)
// ============================================================================

const opaqueId = z.uuid()

export const ssisDataFlowColumnEditSchema = z.object({
  name: z.string().min(1).max(ssisDataFlowLimits.maxNameChars),
  lineageId: z.string().max(ssisDataFlowLimits.maxRefIdChars).optional(),
  dataType: z.string().max(64).optional(),
  length: z.number().int().min(0).max(1_000_000).optional(),
  precision: z.number().int().min(0).max(128).optional(),
  scale: z.number().int().min(0).max(128).optional(),
  codePage: z.number().int().min(0).max(1_000_000).optional()
}).strict()

export const ssisDataFlowComponentEditSchema = z.object({
  id: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  name: z.string().min(1).max(ssisDataFlowLimits.maxNameChars),
  componentClassId: z.string().min(1).max(ssisDataFlowLimits.maxNameChars),
  refId: z.string().max(ssisDataFlowLimits.maxRefIdChars).optional(),
  description: z.string().max(ssisDataFlowLimits.maxDescriptionChars).optional(),
  outputColumns: z.array(ssisDataFlowColumnEditSchema).max(ssisDataFlowLimits.maxColumnsPerComponent).optional()
}).strict()

export const ssisDataFlowPathEditSchema = z.object({
  id: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  startId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  endId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  refId: z.string().max(ssisDataFlowLimits.maxRefIdChars).optional(),
  name: z.string().max(ssisDataFlowLimits.maxNameChars).optional()
}).strict()

export const ssisLoadDataFlowSchema = z.object({
  packageId: opaqueId,
  taskId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  requestId: opaqueId.optional()
}).strict()

export const ssisSaveDataFlowSchema = z.object({
  packageId: opaqueId,
  taskId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  components: z.array(ssisDataFlowComponentEditSchema).max(ssisDataFlowLimits.maxComponents),
  paths: z.array(ssisDataFlowPathEditSchema).max(ssisDataFlowLimits.maxPaths),
  taskLayout: ssisCanvasLayoutSchema.optional(),
  cleanGitMode: z.boolean().optional(),
  requestId: opaqueId.optional()
}).strict()

export const ssisRefreshMetadataSchema = z.object({
  packageId: opaqueId,
  taskId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars),
  componentId: z.string().min(1).max(ssisDataFlowLimits.maxRefIdChars).optional(),
  connectionId: opaqueId.optional(),
  database: z.string().min(1).max(ssisDataFlowLimits.maxObjectNameChars).optional(),
  sqlCommand: z.string().min(1).max(ssisDataFlowLimits.maxSqlCommandChars).optional(),
  tableName: z.string().min(1).max(ssisDataFlowLimits.maxObjectNameChars).optional(),
  flatFilePath: z.string().min(1).max(ssisDataFlowLimits.maxPathChars).optional(),
  flatFileDelimiter: z.string().length(1).optional(),
  flatFileHasHeader: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(ssisDataFlowLimits.minTimeoutSeconds).max(ssisDataFlowLimits.maxTimeoutSeconds).optional(),
  persistToDisk: z.boolean().optional(),
  preferHost: z.boolean().optional(),
  requestId: opaqueId.optional()
}).strict()
