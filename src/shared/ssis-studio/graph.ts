// Shared Control Flow & Event Handlers graph contracts, toolbox definitions, and strict zod schemas (PR 3A).
// Erasable TypeScript where imported by Node scripts.

import { z } from 'zod'
import type { SvgIconId } from '../icons.ts'
import { boundedRecord } from '../zod-bounds.ts'
import { ssisProtectionLevels, type SsisProtectionLevel } from './contracts.ts'
import { ssisFileSha256Schema } from './package-files.ts'

export const ssisConstraintValues = ['Success', 'Failure', 'Completion'] as const
export type SsisConstraintValue = typeof ssisConstraintValues[number]

export const ssisConstraintEvalOps = ['Constraint', 'Expression', 'ExpressionAndConstraint', 'ExpressionOrConstraint'] as const
export type SsisConstraintEvalOp = typeof ssisConstraintEvalOps[number]

export const ssisExecutableKinds = [
  'DataFlow',
  'ExecuteSql',
  'ScriptTask',
  'Sequence',
  'ForLoop',
  'ForEachLoop',
  'FileSystem',
  'Ftp',
  'ExecutePackage',
  'ExecuteProcess',
  'SendMail',
  'WebService',
  'ExpressionTask',
  'Other'
] as const
export type SsisExecutableKind = typeof ssisExecutableKinds[number]

export const ssisStandardEventTypes = [
  'OnError',
  'OnPreExecute',
  'OnPostExecute',
  'OnWarning',
  'OnInformation',
  'OnProgress',
  'OnTaskFailed',
  'OnVariableValueChanged',
  'OnPreValidate',
  'OnPostValidate',
  'OnQueryCancel',
  'OnExecStatusChanged'
] as const
export type SsisStandardEventType = typeof ssisStandardEventTypes[number]

export const ssisGraphLimits = {
  maxExecutables: 4096,
  maxConstraints: 8192,
  maxEventHandlers: 512,
  maxPropertyExpressions: 512,
  maxLayoutNodes: 16_384,
  maxAnnotations: 1024,
  maxDataFlowLayouts: 1024,
  maxEventHandlerLayouts: 1024,
  maxNestingDepth: 48,
  maxNameChars: 512,
  maxRefIdChars: 4096,
  maxCreationNameChars: 1024,
  maxDescriptionChars: 16_384,
  maxExpressionChars: 131_072,
  maxAnnotationChars: 32_768,
  maxObjectDataXmlChars: 2_097_152,
  maxForEachXmlChars: 524_288,
  maxAttributes: 512,
  maxAttributeKeyChars: 2048,
  maxAttributeValueChars: 262_144
} as const

export interface SsisPropertyExpressionDto {
  readonly name: string
  readonly expression: string
}

export interface SsisPrecedenceConstraintDto {
  readonly id: string
  readonly refId: string
  readonly dtsId: string
  readonly objectName: string
  readonly fromRefId: string
  readonly toRefId: string
  readonly value: SsisConstraintValue
  readonly evalOp: SsisConstraintEvalOp
  readonly expression?: string
  readonly logicalAnd: boolean
  readonly disabled: boolean
}

export interface SsisEventHandlerDto {
  readonly id: string
  readonly refId: string
  readonly dtsId: string
  readonly eventName: string
  readonly eventId?: string
  readonly disabled: boolean
  readonly delayValidation?: boolean
  readonly propertyExpressions?: readonly SsisPropertyExpressionDto[]
  readonly attributes?: Readonly<Record<string, string>>
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
}

export interface SsisPackagePropertiesDto {
  readonly objectName: string
  readonly description?: string
  readonly localeId?: number
  readonly versionBuild?: number
  readonly versionGuid?: string
  readonly creatorName?: string
  readonly creatorComputerName?: string
  readonly creationDate?: string
  readonly dtsId?: string
  readonly protectionLevel: SsisProtectionLevel
  readonly delayValidation: boolean
  readonly disableEventHandlers: boolean
  readonly maxConcurrentExecutables?: number
  readonly propertyExpressions: readonly SsisPropertyExpressionDto[]
  readonly attributes?: Readonly<Record<string, string>>
}

export interface SsisExecutableDto {
  readonly id: string
  readonly refId: string
  readonly dtsId: string
  readonly objectName: string
  readonly creationName: string
  readonly executableType?: string
  readonly uiTypeName?: string
  readonly kind: SsisExecutableKind
  readonly isContainer: boolean
  readonly description?: string
  readonly disabled: boolean
  readonly delayValidation: boolean
  readonly hasDataFlow: boolean
  readonly dataFlowComponentCount: number
  readonly propertyExpressions: readonly SsisPropertyExpressionDto[]
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers: readonly SsisEventHandlerDto[]
  /** Canonical non-sensitive `<DTS:ObjectData>` XML for non-DataFlow tasks (e.g. Execute SQL `<SQLTask:SqlTaskData>`). */
  readonly objectDataXml?: string
  /** True when `<DTS:ObjectData>` holds encrypted/sensitive nodes that are withheld from the renderer and preserved on save. */
  readonly hasProtectedObjectData?: boolean
  /** Non-sensitive DTS/custom attributes on `<DTS:Executable>` (e.g. For Loop expressions, MaxErrorCount, TransactionOption). */
  readonly attributes?: Readonly<Record<string, string>>
  /** Canonical non-sensitive `<DTS:ForEachEnumerator>` + `<DTS:ForEachVariableMappings>` XML for ForEach Loop containers. */
  readonly forEachXml?: string
}

export interface SsisNodeGeometryDto {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly collapsed?: boolean
}

export interface SsisCanvasAnnotationDto {
  readonly id: string
  readonly text: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly parentId?: string
}

export interface SsisViewportDto {
  readonly x: number
  readonly y: number
  readonly zoom: number
}

export interface SsisCanvasLayoutDto {
  readonly nodes: Readonly<Record<string, SsisNodeGeometryDto>>
  readonly annotations: readonly SsisCanvasAnnotationDto[]
  readonly viewport?: SsisViewportDto
}

export interface SsisLayoutSidecarDto {
  readonly schemaVersion: number
  readonly packageName: string
  readonly seededFromDesignTime: boolean
  readonly controlFlow: SsisCanvasLayoutDto
  readonly dataFlows: Readonly<Record<string, SsisCanvasLayoutDto>>
  readonly eventHandlers: Readonly<Record<string, SsisCanvasLayoutDto>>
}

export interface SsisPackageGraphDto {
  readonly packageId: string
  readonly projectId?: string
  readonly packageName: string
  readonly relativePath: string
  readonly dtsId: string
  readonly refId: string
  readonly protectionLevel: SsisProtectionLevel
  readonly packageProperties: SsisPackagePropertiesDto
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers: readonly SsisEventHandlerDto[]
  readonly layout: SsisLayoutSidecarDto
  /** The version of the file this graph was read from; a save sends it back as `baseSha256`. */
  readonly fileSha256?: string
}

export interface SsisSavePackageGraphInput {
  readonly packageId: string
  readonly packageProperties?: SsisPackagePropertiesDto
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers: readonly SsisEventHandlerDto[]
  readonly layout?: SsisLayoutSidecarDto
  readonly cleanGitMode?: boolean
  readonly baseSha256?: string
  readonly requestId?: string
}

export interface SsisSavePackageLayoutInput {
  readonly packageId: string
  readonly layout: SsisLayoutSidecarDto
  readonly requestId?: string
}

export interface SsisSavePackageGraphResult {
  readonly saved: boolean
  readonly layoutSaved: boolean
  readonly executableCount: number
  readonly protectionLevel?: SsisProtectionLevel
  readonly fileSha256?: string
}

export interface SsisSavePackageLayoutResult {
  readonly saved: boolean
}

// ============================================================================
// Classification & Control Flow Toolbox metadata
// ============================================================================

export function isContainerKind(kind: SsisExecutableKind): boolean {
  return kind === 'Sequence' || kind === 'ForLoop' || kind === 'ForEachLoop'
}

// SSIS 17 persists the short name even when the task was created with STOCK:ExecuteProcessTask.
function isExecuteProcess(name: string): boolean {
  const type = name.split(',', 1)[0].trim().toLowerCase()
  return type === 'microsoft.executeprocess' || type === 'microsoft.sqlserver.dts.tasks.executeprocess.executeprocess'
}

export function classifyExecutableKind(creationName: string, executableType?: string): SsisExecutableKind {
  const raw = `${creationName} ${executableType ?? ''}`.toLowerCase()
  if (raw.includes('pipeline') || raw.includes('dataflow')) return 'DataFlow'
  if (raw.includes('executesqltask') || raw.includes('sqlserver.dts.tasks.executesql')) return 'ExecuteSql'
  if (raw.includes('scripttask')) return 'ScriptTask'
  if (raw.includes('stock:sequence') || raw.includes('.sequence')) return 'Sequence'
  if (raw.includes('stock:forloop') || raw.includes('.forloop')) return 'ForLoop'
  if (raw.includes('stock:foreachloop') || raw.includes('.foreachloop')) return 'ForEachLoop'
  if (raw.includes('filesystemtask')) return 'FileSystem'
  if (raw.includes('ftptask')) return 'Ftp'
  if (raw.includes('executepackagetask')) return 'ExecutePackage'
  if (raw.includes('executeprocesstask') || isExecuteProcess(creationName) || isExecuteProcess(executableType ?? '')) return 'ExecuteProcess'
  if (raw.includes('sendmailtask')) return 'SendMail'
  if (raw.includes('webservicetask')) return 'WebService'
  if (raw.includes('expressiontask')) return 'ExpressionTask'
  return 'Other'
}

export type SsisToolboxCategory = 'Common' | 'Containers' | 'Other Tasks'

export interface SsisToolboxItem {
  readonly kind: SsisExecutableKind
  readonly category: SsisToolboxCategory
  readonly label: string
  readonly defaultName: string
  readonly description: string
  readonly creationName: string
  readonly executableType: string
  readonly icon: SvgIconId
  readonly accent: 'accent' | 'blue' | 'purple' | 'teal' | 'warning' | 'success' | 'muted'
  readonly isContainer: boolean
}

export const ssisControlFlowToolbox: readonly SsisToolboxItem[] = [
  {
    kind: 'DataFlow',
    category: 'Common',
    label: 'Data Flow Task',
    defaultName: 'Data Flow Task',
    description: 'Move and transform data via pipeline',
    creationName: 'Microsoft.Pipeline',
    executableType: 'Microsoft.Pipeline',
    icon: 'ssis-dataflow',
    accent: 'accent',
    isContainer: false
  },
  {
    kind: 'ExecuteSql',
    category: 'Common',
    label: 'Execute SQL Task',
    defaultName: 'Execute SQL Task',
    description: 'Run T-SQL statements or stored procs',
    creationName: 'Microsoft.ExecuteSQLTask',
    executableType: 'Microsoft.ExecuteSQLTask',
    icon: 'database',
    accent: 'blue',
    isContainer: false
  },
  {
    kind: 'ScriptTask',
    category: 'Common',
    label: 'Script Task',
    defaultName: 'Script Task',
    description: 'Run custom C# code in Control Flow',
    creationName: 'Microsoft.ScriptTask',
    executableType: 'Microsoft.ScriptTask',
    icon: 'ssis-script',
    accent: 'purple',
    isContainer: false
  },
  {
    kind: 'ExpressionTask',
    category: 'Common',
    label: 'Expression Task',
    defaultName: 'Expression Task',
    description: 'Evaluate and assign SSIS expressions',
    creationName: 'Microsoft.ExpressionTask',
    executableType: 'Microsoft.ExpressionTask',
    icon: 'ssis-expression',
    accent: 'teal',
    isContainer: false
  },
  {
    kind: 'Sequence',
    category: 'Containers',
    label: 'Sequence Container',
    defaultName: 'Sequence Container',
    description: 'Group tasks into a transactional scope',
    creationName: 'STOCK:SEQUENCE',
    executableType: 'STOCK:SEQUENCE',
    icon: 'ssis-container',
    accent: 'accent',
    isContainer: true
  },
  {
    kind: 'ForLoop',
    category: 'Containers',
    label: 'For Loop Container',
    defaultName: 'For Loop Container',
    description: 'Repeat tasks while an expression holds',
    creationName: 'STOCK:FORLOOP',
    executableType: 'STOCK:FORLOOP',
    icon: 'agent',
    accent: 'teal',
    isContainer: true
  },
  {
    kind: 'ForEachLoop',
    category: 'Containers',
    label: 'Foreach Loop Container',
    defaultName: 'Foreach Loop Container',
    description: 'Iterate files, rows, or items',
    creationName: 'STOCK:FOREACHLOOP',
    executableType: 'STOCK:FOREACHLOOP',
    icon: 'ssis-container',
    accent: 'teal',
    isContainer: true
  },
  {
    kind: 'ExecutePackage',
    category: 'Other Tasks',
    label: 'Execute Package Task',
    defaultName: 'Execute Package Task',
    description: 'Invoke another SSIS package in project',
    creationName: 'Microsoft.ExecutePackageTask',
    executableType: 'Microsoft.ExecutePackageTask',
    icon: 'ssis-package',
    accent: 'blue',
    isContainer: false
  },
  {
    kind: 'FileSystem',
    category: 'Other Tasks',
    label: 'File System Task',
    defaultName: 'File System Task',
    description: 'Copy, move, delete files or folders',
    creationName: 'Microsoft.FileSystemTask',
    executableType: 'Microsoft.FileSystemTask',
    icon: 'drive',
    accent: 'warning',
    isContainer: false
  },
  {
    kind: 'Ftp',
    category: 'Other Tasks',
    label: 'FTP Task',
    defaultName: 'FTP Task',
    description: 'Send or receive remote files via FTP',
    creationName: 'Microsoft.FtpTask',
    executableType: 'Microsoft.FtpTask',
    icon: 'ssis-deploy',
    accent: 'warning',
    isContainer: false
  },
  {
    kind: 'ExecuteProcess',
    category: 'Other Tasks',
    label: 'Execute Process Task',
    defaultName: 'Execute Process Task',
    description: 'Run an external executable or CLI tool',
    creationName: 'Microsoft.ExecuteProcess',
    executableType: 'Microsoft.ExecuteProcess',
    icon: 'step-cmdexec',
    accent: 'muted',
    isContainer: false
  },
  {
    kind: 'SendMail',
    category: 'Other Tasks',
    label: 'Send Mail Task',
    defaultName: 'Send Mail Task',
    description: 'Send SMTP notification email',
    creationName: 'Microsoft.SendMailTask',
    executableType: 'Microsoft.SendMailTask',
    icon: 'agent-operator',
    accent: 'success',
    isContainer: false
  }
] as const

export function toolboxItemForKind(kind: SsisExecutableKind): SsisToolboxItem {
  return ssisControlFlowToolbox.find(item => item.kind === kind) ?? {
    kind: 'Other',
    category: 'Other Tasks',
    label: 'Task',
    defaultName: 'Task',
    description: 'Custom or third-party SSIS executable',
    creationName: 'Microsoft.Task',
    executableType: 'Microsoft.Task',
    icon: 'ssis-controlflow',
    accent: 'muted',
    isContainer: false
  }
}

// ============================================================================
// Strict Zod Schemas for Renderer -> Main Graph IPC (opaque IDs only)
// ============================================================================

const opaqueId = z.uuid()
const finiteNumber = z.number().refine(Number.isFinite, 'Expected a finite number.')

export const ssisNodeGeometrySchema = z.object({
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber.refine(v => v >= 0 && v <= 100_000, 'Invalid width.'),
  height: finiteNumber.refine(v => v >= 0 && v <= 100_000, 'Invalid height.'),
  collapsed: z.boolean().optional()
}).strict()

export const ssisCanvasAnnotationSchema = z.object({
  id: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  text: z.string().max(ssisGraphLimits.maxAnnotationChars),
  x: finiteNumber,
  y: finiteNumber,
  width: finiteNumber.refine(v => v >= 0 && v <= 100_000, 'Invalid width.'),
  height: finiteNumber.refine(v => v >= 0 && v <= 100_000, 'Invalid height.'),
  parentId: z.string().min(1).max(ssisGraphLimits.maxRefIdChars).optional()
}).strict()

export const ssisViewportSchema = z.object({
  x: finiteNumber,
  y: finiteNumber,
  zoom: finiteNumber.refine(v => v > 0 && v <= 16, 'Invalid zoom.')
}).strict()

export const ssisCanvasLayoutSchema = z.object({
  nodes: boundedRecord(z.record(z.string().min(1).max(ssisGraphLimits.maxRefIdChars), ssisNodeGeometrySchema), ssisGraphLimits.maxLayoutNodes, 'Too many layout nodes.'),
  annotations: z.array(ssisCanvasAnnotationSchema).max(ssisGraphLimits.maxAnnotations),
  viewport: ssisViewportSchema.optional()
}).strict()

export const ssisLayoutSidecarSchema = z.object({
  schemaVersion: z.number().int().min(1).max(1),
  packageName: z.string().min(1).max(ssisGraphLimits.maxNameChars),
  seededFromDesignTime: z.boolean(),
  controlFlow: ssisCanvasLayoutSchema,
  dataFlows: boundedRecord(z.record(z.string().min(1).max(ssisGraphLimits.maxRefIdChars), ssisCanvasLayoutSchema), ssisGraphLimits.maxDataFlowLayouts, 'Too many data flow layouts.'),
  eventHandlers: boundedRecord(z.record(z.string().min(1).max(ssisGraphLimits.maxRefIdChars), ssisCanvasLayoutSchema), ssisGraphLimits.maxEventHandlerLayouts, 'Too many event handler layouts.')
}).strict()

export const ssisPropertyExpressionSchema = z.object({
  name: z.string().min(1).max(ssisGraphLimits.maxNameChars),
  expression: z.string().max(ssisGraphLimits.maxExpressionChars)
}).strict()

export const ssisPrecedenceConstraintSchema = z.object({
  id: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  refId: z.string().max(ssisGraphLimits.maxRefIdChars),
  dtsId: z.string().max(ssisGraphLimits.maxRefIdChars),
  objectName: z.string().max(ssisGraphLimits.maxNameChars),
  fromRefId: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  toRefId: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  value: z.enum(ssisConstraintValues),
  evalOp: z.enum(ssisConstraintEvalOps),
  expression: z.string().max(ssisGraphLimits.maxExpressionChars).optional(),
  logicalAnd: z.boolean(),
  disabled: z.boolean()
}).strict()

const ssisAttributeRecordSchema = boundedRecord(z.record(
  z.string().min(1).max(ssisGraphLimits.maxAttributeKeyChars).refine(k => !k.includes('\0'), 'Attribute key contains NUL.'),
  z.string().max(ssisGraphLimits.maxAttributeValueChars).refine(v => !v.includes('\0'), 'Attribute value contains NUL.')
), ssisGraphLimits.maxAttributes, 'Too many attributes.')

export const ssisPackagePropertiesSchema = z.object({
  objectName: z.string().trim().min(1).max(ssisGraphLimits.maxNameChars).refine(s => !s.includes('\0'), 'ObjectName contains NUL.'),
  description: z.string().max(ssisGraphLimits.maxDescriptionChars).refine(s => !s.includes('\0'), 'Description contains NUL.').optional(),
  localeId: z.number().int().min(0).max(0x7FFFFFFF).optional(),
  versionBuild: z.number().int().min(0).max(0x7FFFFFFF).optional(),
  versionGuid: z.string().max(128).refine(s => !s.includes('\0'), 'VersionGuid contains NUL.').optional(),
  creatorName: z.string().max(ssisGraphLimits.maxNameChars).refine(s => !s.includes('\0'), 'CreatorName contains NUL.').optional(),
  creatorComputerName: z.string().max(ssisGraphLimits.maxNameChars).refine(s => !s.includes('\0'), 'CreatorComputerName contains NUL.').optional(),
  creationDate: z.string().max(128).refine(s => !s.includes('\0'), 'CreationDate contains NUL.').optional(),
  dtsId: z.string().max(ssisGraphLimits.maxRefIdChars).refine(s => !s.includes('\0'), 'DTSID contains NUL.').optional(),
  protectionLevel: z.enum(ssisProtectionLevels),
  delayValidation: z.boolean(),
  disableEventHandlers: z.boolean(),
  maxConcurrentExecutables: z.number().int().min(-1).max(1024).optional(),
  propertyExpressions: z.array(ssisPropertyExpressionSchema).max(ssisGraphLimits.maxPropertyExpressions),
  attributes: ssisAttributeRecordSchema.optional()
}).strict()

export const ssisEventHandlerSchema: z.ZodType<SsisEventHandlerDto> = z.lazy(() => z.object({
  id: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  refId: z.string().max(ssisGraphLimits.maxRefIdChars),
  dtsId: z.string().max(ssisGraphLimits.maxRefIdChars),
  eventName: z.string().min(1).max(ssisGraphLimits.maxNameChars),
  eventId: z.string().max(ssisGraphLimits.maxNameChars).optional(),
  disabled: z.boolean(),
  delayValidation: z.boolean().optional(),
  propertyExpressions: z.array(ssisPropertyExpressionSchema).max(ssisGraphLimits.maxPropertyExpressions).optional(),
  attributes: ssisAttributeRecordSchema.optional(),
  executables: z.array(ssisExecutableSchema).max(ssisGraphLimits.maxExecutables),
  precedenceConstraints: z.array(ssisPrecedenceConstraintSchema).max(ssisGraphLimits.maxConstraints)
}).strict())

export const ssisExecutableSchema: z.ZodType<SsisExecutableDto> = z.lazy(() => z.object({
  id: z.string().min(1).max(ssisGraphLimits.maxRefIdChars),
  refId: z.string().max(ssisGraphLimits.maxRefIdChars),
  dtsId: z.string().max(ssisGraphLimits.maxRefIdChars),
  objectName: z.string().min(1).max(ssisGraphLimits.maxNameChars),
  creationName: z.string().min(1).max(ssisGraphLimits.maxCreationNameChars),
  executableType: z.string().max(ssisGraphLimits.maxCreationNameChars).optional(),
  uiTypeName: z.string().max(ssisGraphLimits.maxCreationNameChars).optional(),
  kind: z.enum(ssisExecutableKinds),
  isContainer: z.boolean(),
  description: z.string().max(ssisGraphLimits.maxDescriptionChars).optional(),
  disabled: z.boolean(),
  delayValidation: z.boolean(),
  hasDataFlow: z.boolean(),
  dataFlowComponentCount: z.number().int().min(0).max(10_000),
  propertyExpressions: z.array(ssisPropertyExpressionSchema).max(ssisGraphLimits.maxPropertyExpressions),
  executables: z.array(ssisExecutableSchema).max(ssisGraphLimits.maxExecutables),
  precedenceConstraints: z.array(ssisPrecedenceConstraintSchema).max(ssisGraphLimits.maxConstraints),
  eventHandlers: z.array(ssisEventHandlerSchema).max(ssisGraphLimits.maxEventHandlers),
  objectDataXml: z.string().max(ssisGraphLimits.maxObjectDataXmlChars).optional(),
  hasProtectedObjectData: z.boolean().optional(),
  attributes: boundedRecord(z.record(z.string().min(1).max(ssisGraphLimits.maxAttributeKeyChars), z.string().max(ssisGraphLimits.maxAttributeValueChars)), ssisGraphLimits.maxAttributes, 'Too many executable attributes.').optional(),
  forEachXml: z.string().max(ssisGraphLimits.maxForEachXmlChars).optional()
}).strict())

function checkDepthAndCount(
  executables: readonly SsisExecutableDto[],
  eventHandlers: readonly SsisEventHandlerDto[],
  depth = 0,
  counts = { execs: 0, handlers: 0 }
): boolean {
  if (depth > ssisGraphLimits.maxNestingDepth) return false
  for (const exec of executables) {
    counts.execs++
    if (counts.execs > ssisGraphLimits.maxExecutables) return false
    if (!checkDepthAndCount(exec.executables, exec.eventHandlers, depth + 1, counts)) return false
  }
  for (const eh of eventHandlers) {
    counts.handlers++
    if (counts.handlers > ssisGraphLimits.maxEventHandlers) return false
    if (!checkDepthAndCount(eh.executables, [], depth + 1, counts)) return false
  }
  return true
}

export const ssisLoadPackageGraphSchema = z.object({
  packageId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisSavePackageGraphSchema = z.object({
  packageId: opaqueId,
  packageProperties: ssisPackagePropertiesSchema.optional(),
  executables: z.array(ssisExecutableSchema).max(ssisGraphLimits.maxExecutables),
  precedenceConstraints: z.array(ssisPrecedenceConstraintSchema).max(ssisGraphLimits.maxConstraints),
  eventHandlers: z.array(ssisEventHandlerSchema).max(ssisGraphLimits.maxEventHandlers),
  layout: ssisLayoutSidecarSchema.optional(),
  cleanGitMode: z.boolean().optional(),
  baseSha256: ssisFileSha256Schema.optional(),
  requestId: opaqueId.optional()
}).strict().refine(
  input => checkDepthAndCount(input.executables, input.eventHandlers),
  'Package graph exceeds maximum executable count or container nesting depth.'
)

export const ssisSavePackageLayoutSchema = z.object({
  packageId: opaqueId,
  layout: ssisLayoutSidecarSchema,
  requestId: opaqueId.optional()
}).strict()
