// Shared SSIS Studio Unified Property Schema, Engine & Properties RPC Contracts.
// Pure TypeScript with zero DOM/Node dependencies so Vitest, Main, and Renderer share one single source of truth.

import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import {
  ssisConnectionExpressionProperties,
  type SsisConnectionManagerView,
  type SsisPropertyExpressionView
} from './connections.ts'
import {
  ssisDeploymentModels,
  ssisProtectionLevels,
  ssisStudioLimits,
  ssisTargetVersions,
  type SsisDeploymentModel,
  type SsisProtectionLevel,
  type SsisTargetServerVersion
} from './contracts.ts'
import type {
  SsisDataFlowComponentDto,
  SsisDataFlowPathDto,
  SsisDataFlowPropertyDto
} from './dataflow.ts'
import {
  applyForLoopConfig,
  parseExecuteSqlConfigResult,
  parseForLoopConfig,
  serializeExecuteSqlConfig,
  sqlResultSetModes,
  sqlSourceTypes,
  standardExecutableAttributes,
  type SqlResultSetMode,
  type SqlSourceType,
  type StandardExecutableAttributeSpec
} from './editor-codecs.ts'
import {
  ssisConstraintEvalOps,
  ssisConstraintValues,
  ssisGraphLimits,
  ssisPackagePropertiesSchema,
  type SsisConstraintEvalOp,
  type SsisConstraintValue,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto,
  type SsisPropertyExpressionDto
} from './graph.ts'

export { standardExecutableAttributes, type StandardExecutableAttributeSpec }

// ============================================================================
// Project & Closed-Package Properties DTOs & Main-Only Backend RPC Contracts
// ============================================================================

export interface SsisProjectConfigurationDto {
  readonly name: string
  readonly targetServerVersion: SsisTargetServerVersion
  readonly protectionLevel: SsisProtectionLevel
}

export interface SsisProjectPropertiesDto {
  readonly projectId?: string
  readonly projectKey: string
  readonly name: string
  readonly projectGuid: string
  readonly productVersion: string
  readonly schemaVersion: string
  readonly description: string
  readonly deploymentModel: SsisDeploymentModel
  readonly targetServerVersion: SsisTargetServerVersion
  readonly activeConfiguration: string
  readonly configurations: readonly SsisProjectConfigurationDto[]
  readonly protectionLevel: SsisProtectionLevel
  readonly requiresPassword: boolean
  readonly locked: boolean
  readonly packageCount: number
  readonly connectionCount: number
  /** Non-sensitive `<SSIS:Properties>` custom key/value pairs (excludes Name, ProtectionLevel, Description, and sensitive keys). */
  readonly properties: Readonly<Record<string, string>>
}

export interface SsisSaveProjectPropertiesInput {
  readonly projectId: string
  readonly description?: string
  readonly deploymentModel?: SsisDeploymentModel
  readonly targetServerVersion?: SsisTargetServerVersion
  readonly activeConfiguration?: string
  readonly protectionLevel?: SsisProtectionLevel
  /** When true and `protectionLevel` changes, atomically cascades across `Project.params`, `.dtsx`, `.conmgr`, and `.dtproj`. */
  readonly cascadeProtectionLevel?: boolean
  /** Optional write-only password when switching to password-encrypted modes; never echoed back. */
  readonly password?: string
  /** When true alongside `password`, persists the password in the OS-backed SSIS Vault after save succeeds. */
  readonly rememberInVault?: boolean
  readonly properties?: Readonly<Record<string, string>>
  readonly requestId?: string
}

export interface SsisSaveProjectPropertiesResult {
  readonly properties: SsisProjectPropertiesDto
  readonly cascadedPackages: number
  readonly cascadedConnections: number
  readonly cascadedProjectParams: boolean
  readonly savedToVault?: boolean
  readonly vaultWarning?: string
}

export interface SsisPackagePropertiesSnapshot {
  readonly packageId?: string
  readonly projectId?: string
  readonly packageName: string
  readonly relativePath?: string
  readonly dtsId: string
  readonly refId: string
  readonly properties: SsisPackagePropertiesDto
}

export interface SsisSavePackagePropertiesInput {
  readonly packageId: string
  readonly packageProperties: SsisPackagePropertiesDto
  readonly cleanGitMode?: boolean
  readonly requestId?: string
}

export interface SsisSavePackagePropertiesResult {
  readonly saved: boolean
  readonly packageId?: string
  readonly projectId?: string
  readonly packageName: string
  readonly relativePath?: string
  readonly dtsId: string
  readonly refId: string
  readonly properties: SsisPackagePropertiesDto
}

export interface SsisStudioPropertiesMainMethods {
  'ssisStudio.getProjectProperties': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
    }
    result: SsisProjectPropertiesDto
  }
  'ssisStudio.saveProjectProperties': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly description?: string
      readonly deploymentModel?: SsisDeploymentModel
      readonly targetServerVersion?: SsisTargetServerVersion
      readonly activeConfiguration?: string
      readonly protectionLevel?: SsisProtectionLevel
      readonly cascadeProtectionLevel?: boolean
      readonly password?: string
      readonly properties?: Readonly<Record<string, string>>
    }
    result: SsisSaveProjectPropertiesResult
  }
  'ssisStudio.getPackageProperties': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
    }
    result: SsisPackagePropertiesSnapshot
  }
  'ssisStudio.savePackageProperties': {
    params: {
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly rootPath: string
      readonly packagePath: string
      readonly packageProperties: SsisPackagePropertiesDto
      readonly cleanGitMode?: boolean
    }
    result: SsisSavePackagePropertiesResult
  }
}

// ============================================================================
// Sensitive Key / XML Attribute Name Guards (mirrored in C#)
// ============================================================================

const sensitiveAttrLocals = new Set([
  'password',
  'passwordverifier',
  'salt',
  'iv',
  'sensitive',
  'encrypteddata',
  'ciphervalue'
])

const managedProjectPropertyKeys = new Set(['name', 'protectionlevel', 'description'])

const reservedExecutableAttrLocals = new Set([
  'refid',
  'creationname',
  'description',
  'dtsid',
  'executabletype',
  'objectname',
  'disabled',
  'delayvalidation'
])

const reservedEventHandlerAttrLocals = new Set([
  'refid',
  'creationname',
  'dtsid',
  'eventid',
  'eventname',
  'disabled',
  'delayvalidation'
])

const reservedPackageRootAttrLocals = new Set([
  'refid',
  'creationdate',
  'creationname',
  'creatorcomputername',
  'creatorname',
  'description',
  'dtsid',
  'executabletype',
  'localeid',
  'objectname',
  'packagetype',
  'protectionlevel',
  'versionbuild',
  'versionguid',
  'delayvalidation',
  'disableeventhandlers',
  'maxconcurrentexecutables'
])

const xmlAttrNamePattern = /^(?:DTS:)?[A-Za-z_][A-Za-z0-9_.-]*$/

export function isSensitivePropertyKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  const local = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed
  return sensitiveAttrLocals.has(local.toLowerCase())
}

export function isSensitiveProjectPropertyKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  return sensitiveAttrLocals.has(lower) || lower.includes('password') || lower.includes('secret')
}

export function isValidXmlAttributeKey(key: string, reservedLocals?: ReadonlySet<string>): boolean {
  const trimmed = key.trim()
  if (!trimmed || trimmed.length > ssisGraphLimits.maxAttributeKeyChars || trimmed.includes('\0')) return false
  if (trimmed.toLowerCase().startsWith('xmlns')) return false
  if (!xmlAttrNamePattern.test(trimmed)) return false
  if (isSensitivePropertyKey(trimmed)) return false
  const local = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed
  if (reservedLocals && reservedLocals.has(local.toLowerCase())) return false
  return true
}

export function validateCustomAttributeKey(
  key: string,
  targetKind: 'package' | 'executable' | 'eventHandler',
  existingAttributes?: Readonly<Record<string, string>>
): string | null {
  const trimmed = key.trim()
  if (!trimmed) return 'Attribute name is required.'
  if (trimmed.length > ssisGraphLimits.maxAttributeKeyChars) {
    return `Attribute name cannot exceed ${ssisGraphLimits.maxAttributeKeyChars} characters.`
  }
  if (trimmed.includes('\0')) return 'Attribute name contains an invalid NUL character.'
  if (trimmed.toLowerCase().startsWith('xmlns')) return 'Namespace declarations cannot be added as custom attributes.'
  if (!xmlAttrNamePattern.test(trimmed)) {
    return `'${trimmed}' is not a valid XML attribute name (use letters, digits, _, ., -, or optional DTS: prefix).`
  }
  if (isSensitivePropertyKey(trimmed)) {
    return `'${trimmed}' is a sensitive attribute and cannot be edited here.`
  }
  const local = (trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed).toLowerCase()
  const reserved = targetKind === 'package'
    ? reservedPackageRootAttrLocals
    : targetKind === 'eventHandler'
      ? reservedEventHandlerAttrLocals
      : reservedExecutableAttrLocals
  if (reserved.has(local)) {
    return `'${trimmed}' is already managed as a standard property.`
  }
  const managedSpecs = targetKind === 'package'
    ? standardPackageAttributeSpecs
    : targetKind === 'executable'
      ? [...standardExecutableAttributes, extraExecutableDisableEventHandlersSpec]
      : standardExecutableAttributes
  if (managedSpecs.some(spec => normalizeAttrLocal(spec.key) === local)) {
    return `'${trimmed}' is already managed as a standard property.`
  }
  if (existingAttributes) {
    const duplicate = Object.keys(existingAttributes).find(existingKey => normalizeAttrLocal(existingKey) === local)
    if (duplicate) {
      return `Attribute '${duplicate}' already exists.`
    }
  }
  return null
}

export function validateCustomProjectPropertyKey(
  key: string,
  existingProperties?: Readonly<Record<string, string>>
): string | null {
  const trimmed = key.trim()
  if (!trimmed) return 'Property name is required.'
  if (trimmed.length > ssisGraphLimits.maxAttributeKeyChars) {
    return `Property name cannot exceed ${ssisGraphLimits.maxAttributeKeyChars} characters.`
  }
  if (trimmed.includes('\0')) return 'Property name contains an invalid NUL character.'
  if (isSensitiveProjectPropertyKey(trimmed)) {
    return `'${trimmed}' is a sensitive property and cannot be edited here.`
  }
  if (managedProjectPropertyKeys.has(trimmed.toLowerCase())) {
    return `'${trimmed}' is already managed as a standard project property.`
  }
  if (existingProperties) {
    const dup = Object.keys(existingProperties).find(k => k.toLowerCase() === trimmed.toLowerCase())
    if (dup) return `Property '${dup}' already exists.`
  }
  return null
}

// ============================================================================
// Strict Zod Schemas for Main IPC Validation (Opaque Handles Only)
// ============================================================================

const opaqueId = z.uuid()

const projectPropertyRecordSchema = boundedRecord(z.record(
  z.string().trim().min(1).max(ssisGraphLimits.maxAttributeKeyChars)
    .refine(k => !k.includes('\0'), 'Property key contains NUL.')
    .refine(k => !isSensitiveProjectPropertyKey(k), 'Sensitive project properties cannot be edited through saveProjectProperties.'),
  z.string().max(ssisGraphLimits.maxAttributeValueChars).refine(v => !v.includes('\0'), 'Property value contains NUL.')
), ssisGraphLimits.maxAttributes, 'Too many custom project properties.')

export const ssisGetProjectPropertiesSchema = z.object({
  projectId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisSaveProjectPropertiesSchema = z.object({
  projectId: opaqueId,
  description: z.string().max(ssisGraphLimits.maxDescriptionChars).refine(s => !s.includes('\0'), 'Description contains NUL.').optional(),
  deploymentModel: z.enum(ssisDeploymentModels).optional(),
  targetServerVersion: z.enum(ssisTargetVersions).optional(),
  activeConfiguration: z.string().trim().min(1).max(ssisStudioLimits.maxNameChars).refine(s => !s.includes('\0'), 'Configuration name contains NUL.').optional(),
  protectionLevel: z.enum(ssisProtectionLevels).optional(),
  cascadeProtectionLevel: z.boolean().optional(),
  password: z.string().max(ssisStudioLimits.maxPasswordChars).refine(s => !s.includes('\0'), 'Password contains NUL.').optional(),
  rememberInVault: z.boolean().optional(),
  properties: projectPropertyRecordSchema.optional(),
  requestId: opaqueId.optional()
}).strict()

export const ssisGetPackagePropertiesSchema = z.object({
  packageId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisSavePackagePropertiesSchema = z.object({
  packageId: opaqueId,
  packageProperties: ssisPackagePropertiesSchema,
  cleanGitMode: z.boolean().optional(),
  requestId: opaqueId.optional()
}).strict()

// ============================================================================
// Unified Declarative Property Schema Model
// ============================================================================

export type SsisPropertyTargetKind =
  | 'project'
  | 'package'
  | 'executable'
  | 'multiExecutable'
  | 'constraint'
  | 'eventHandler'
  | 'dfComponent'
  | 'dfPath'
  | 'connection'

export type SsisPropertyValueType = 'string' | 'number' | 'boolean' | 'enum' | 'readonly' | 'secret'

export type SsisPropertyCategory =
  | 'General'
  | 'Build & Target'
  | 'Execution'
  | 'Transactions'
  | 'Security'
  | 'Evaluation'
  | 'Connection'
  | 'Debugging'
  | 'Buffer & Engine'
  | 'Task Properties'
  | 'Component Properties'
  | 'Custom Attributes'
  | 'Custom Project Properties'

export const ssisPropertyCategoryOrder: readonly SsisPropertyCategory[] = [
  'General',
  'Build & Target',
  'Execution',
  'Evaluation',
  'Transactions',
  'Security',
  'Buffer & Engine',
  'Task Properties',
  'Connection',
  'Component Properties',
  'Debugging',
  'Custom Attributes',
  'Custom Project Properties'
] as const

export interface SsisPropertyOption {
  readonly value: string
  readonly label: string
}

export interface SsisPropertyDescriptor {
  readonly id: string
  /** Underlying SSIS XML attribute/element/property key (e.g. `DTS:MaxErrorCount`, `TargetServerVersion`). */
  readonly xmlKey: string
  readonly label: string
  readonly category: SsisPropertyCategory
  readonly type: SsisPropertyValueType
  /** Current value serialized as string (`'True'`/`'False'` for booleans; raw XML token for enums; `''` for secrets). */
  readonly value: string
  readonly defaultValue?: string
  readonly description: string
  readonly readOnly?: boolean
  readonly options?: readonly SsisPropertyOption[]
  readonly min?: number
  readonly max?: number
  readonly supportsExpression?: boolean
  readonly expressionName?: string
  readonly expression?: string
  readonly isMixed?: boolean
  readonly isCustom?: boolean
  readonly badge?: string
  readonly hasSecret?: boolean
  readonly warning?: string
}

export const MULTI_VALUE_PLACEHOLDER = '(Multiple values)'

export type SsisPropertySortMode = 'categorized' | 'alphabetical'
export type SsisPropertyFilterMode = 'all' | 'modified' | 'fx'

export interface SsisPropertyFilterOptions {
  readonly query?: string
  readonly filter?: SsisPropertyFilterMode
  readonly sort?: SsisPropertySortMode
}

export interface SsisPropertyGroup {
  readonly category: SsisPropertyCategory | 'All Properties'
  readonly items: readonly SsisPropertyDescriptor[]
}

export type SsisPropertyTarget =
  | { readonly kind: 'project'; readonly projectId: string; readonly projectName: string }
  | { readonly kind: 'package'; readonly packageId: string; readonly projectId?: string; readonly packageName: string }
  | { readonly kind: 'executable'; readonly packageId: string; readonly projectId?: string; readonly executableId: string; readonly executableName: string }
  | { readonly kind: 'multiExecutable'; readonly packageId: string; readonly projectId?: string; readonly executableIds: readonly string[] }
  | { readonly kind: 'constraint'; readonly packageId: string; readonly projectId?: string; readonly constraintId: string; readonly constraintName: string }
  | { readonly kind: 'eventHandler'; readonly packageId: string; readonly projectId?: string; readonly eventHandlerId: string; readonly eventName: string }
  | { readonly kind: 'dfComponent'; readonly packageId: string; readonly projectId?: string; readonly taskId: string; readonly componentId: string; readonly componentName: string }
  | { readonly kind: 'dfPath'; readonly packageId: string; readonly projectId?: string; readonly taskId: string; readonly pathId: string; readonly pathName: string }
  | { readonly kind: 'connection'; readonly projectId: string; readonly connectionId: string; readonly connectionName: string; readonly packageId?: string }

// ============================================================================
// Standard Attribute Definitions (Derived from Single Source of Truth)
// ============================================================================

const extraExecutableDisableEventHandlersSpec: StandardExecutableAttributeSpec = {
  key: 'DTS:DisableEventHandlers',
  label: 'DisableEventHandlers',
  category: 'Execution',
  type: 'boolean',
  defaultValue: 'False',
  description: 'Skip firing event handlers for this executable at runtime.',
  expressionName: 'DisableEventHandlers'
}

export const standardPackageExtraAttributes: readonly StandardExecutableAttributeSpec[] = [
  {
    key: 'DTS:CheckpointUsage',
    label: 'CheckpointUsage',
    category: 'Execution',
    type: 'enum',
    options: ['0 (Never)', '1 (IfExists)', '2 (Always)'],
    defaultValue: '0 (Never)',
    description: 'Controls whether the package restarts from an existing checkpoint file.'
  },
  {
    key: 'DTS:SaveCheckpoints',
    label: 'SaveCheckpoints',
    category: 'Execution',
    type: 'boolean',
    defaultValue: 'False',
    description: 'Saves checkpoint state so the package can resume after a failure.'
  },
  {
    key: 'DTS:SuppressConfigurationWarnings',
    label: 'SuppressConfigurationWarnings',
    category: 'Execution',
    type: 'boolean',
    defaultValue: 'False',
    description: 'Suppresses warnings raised when loading package configurations.'
  }
] as const

const standardPackageAttributeSpecs: readonly StandardExecutableAttributeSpec[] = [
  ...standardExecutableAttributes,
  ...standardPackageExtraAttributes
]

export const standardDataFlowTaskAttributes: readonly {
  readonly key: string
  readonly label: string
  readonly type: 'number' | 'boolean'
  readonly defaultValue: string
  readonly description: string
  readonly expressionName: string
  readonly min?: number
  readonly max?: number
}[] = [
  {
    key: 'DTS:DefaultBufferMaxRows',
    label: 'DefaultBufferMaxRows',
    type: 'number',
    defaultValue: '10000',
    description: 'Maximum number of rows contained in each Data Flow pipeline buffer.',
    expressionName: 'DefaultBufferMaxRows',
    min: 1,
    max: 2_147_483_647
  },
  {
    key: 'DTS:DefaultBufferSize',
    label: 'DefaultBufferSize',
    type: 'number',
    defaultValue: '10485760',
    description: 'Default buffer memory size in bytes (10 MiB default).',
    expressionName: 'DefaultBufferSize',
    min: 65_536,
    max: 1_073_741_824
  },
  {
    key: 'DTS:AutoAdjustBufferSize',
    label: 'AutoAdjustBufferSize',
    type: 'boolean',
    defaultValue: 'False',
    description: 'Automatically size pipeline buffers based on row width and DefaultBufferMaxRows.',
    expressionName: 'AutoAdjustBufferSize'
  },
  {
    key: 'DTS:EngineThreads',
    label: 'EngineThreads',
    type: 'number',
    defaultValue: '10',
    description: 'Suggested number of worker threads the Data Flow engine may create.',
    expressionName: 'EngineThreads',
    min: 1,
    max: 1024
  }
] as const

// ============================================================================
// Internal Value Normalization Helpers
// ============================================================================

function normalizeAttrLocal(key: string): string {
  const trimmed = key.trim().toLowerCase()
  return trimmed.startsWith('dts:') ? trimmed.slice(4) : trimmed
}

function getAttrValue(attrs: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  if (!attrs) return undefined
  if (Object.hasOwn(attrs, key)) return attrs[key]
  const local = normalizeAttrLocal(key)
  for (const [k, v] of Object.entries(attrs)) {
    if (normalizeAttrLocal(k) === local) return v
  }
  return undefined
}

function setOrDeleteAttr(
  attrs: Readonly<Record<string, string>> | undefined,
  key: string,
  nextValue: string | undefined
): Readonly<Record<string, string>> {
  const local = normalizeAttrLocal(key)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (normalizeAttrLocal(k) !== local) out[k] = v
  }
  if (nextValue !== undefined) {
    out[key] = nextValue
  }
  return out
}

function parseOptionSpec(opt: string): SsisPropertyOption {
  const match = /^([^\s(]+)\s*\(([^)]+)\)$/.exec(opt.trim())
  if (match) {
    return { value: match[1]!, label: `${match[1]!} (${match[2]!})` }
  }
  const clean = opt.trim()
  return { value: clean, label: clean }
}

function parseOptions(options?: readonly string[]): readonly SsisPropertyOption[] | undefined {
  return options ? options.map(parseOptionSpec) : undefined
}

function canonicalDefaultOfSpec(spec: StandardExecutableAttributeSpec): string {
  if (spec.type === 'enum' && spec.options) {
    return parseOptionSpec(spec.defaultValue).value
  }
  return spec.defaultValue
}

function normalizeBoolString(raw: string | boolean | undefined, fallback = 'False'): string {
  if (typeof raw === 'boolean') return raw ? 'True' : 'False'
  if (raw === undefined) return fallback
  const lower = raw.trim().toLowerCase()
  if (!lower) return fallback
  if (lower === 'true' || lower === '1' || lower === '-1') return 'True'
  if (lower === 'false' || lower === '0') return 'False'
  return fallback
}

function parseBoolString(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  return lower === 'true' || lower === '1' || lower === '-1'
}

function normalizeEnumValue(raw: string | undefined, options: readonly SsisPropertyOption[], fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return fallback
  const lower = trimmed.toLowerCase()
  for (const opt of options) {
    if (opt.value.toLowerCase() === lower || opt.label.toLowerCase() === lower) {
      return opt.value
    }
    const paren = /\(([^)]+)\)/.exec(opt.label)?.[1]
    if (paren && paren.toLowerCase() === lower) {
      return opt.value
    }
  }
  return trimmed
}

function findExpression(
  expressions: readonly { readonly name: string; readonly expression: string }[] | undefined,
  ...candidateNames: readonly string[]
): string | undefined {
  if (!expressions || expressions.length === 0) return undefined
  const targets = candidateNames.filter(Boolean).map(n => n.toLowerCase())
  for (const pe of expressions) {
    if (targets.includes(pe.name.trim().toLowerCase())) {
      return pe.expression
    }
  }
  return undefined
}

function upsertPropertyExpression<T extends { readonly name: string; readonly expression: string }>(
  list: readonly T[] | undefined,
  expressionName: string,
  nextExpression: string | undefined
): readonly { readonly name: string; readonly expression: string }[] {
  const trimmedName = expressionName.trim()
  if (!trimmedName) return list ?? []
  const lower = trimmedName.toLowerCase()
  const filtered = (list ?? []).filter(pe => pe.name.trim().toLowerCase() !== lower)
  const trimmedExpr = nextExpression?.trim() ?? ''
  if (!trimmedExpr) return filtered
  return [...filtered, { name: trimmedName, expression: nextExpression! }]
}

function descriptorFromAttributeSpec(
  spec: StandardExecutableAttributeSpec,
  attrs: Readonly<Record<string, string>> | undefined,
  expressions?: readonly SsisPropertyExpressionDto[]
): SsisPropertyDescriptor {
  const options = parseOptions(spec.options)
  const defaultValue = canonicalDefaultOfSpec(spec)
  const raw = getAttrValue(attrs, spec.key)
  let value: string
  if (spec.type === 'boolean') {
    value = normalizeBoolString(raw, defaultValue)
  } else if (spec.type === 'enum' && options) {
    value = normalizeEnumValue(raw, options, defaultValue)
  } else {
    value = raw !== undefined && raw !== '' ? raw : defaultValue
  }

  const exprName = spec.expressionName
  const expr = exprName ? findExpression(expressions, exprName, spec.label, spec.key.replace(/^DTS:/i, '')) : undefined

  return {
    id: `attr:${spec.key}`,
    xmlKey: spec.key,
    label: spec.label,
    category: spec.category,
    type: spec.type,
    value,
    defaultValue,
    description: spec.description,
    ...(options ? { options } : {}),
    ...(spec.min !== undefined ? { min: spec.min } : {}),
    ...(spec.max !== undefined ? { max: spec.max } : {}),
    ...(exprName ? { supportsExpression: true, expressionName: exprName } : {}),
    ...(expr !== undefined ? { expression: expr } : {})
  }
}

function buildCustomAttributeDescriptors(
  attrs: Readonly<Record<string, string>> | undefined,
  handledKeys: readonly string[],
  reservedLocals: ReadonlySet<string>
): SsisPropertyDescriptor[] {
  if (!attrs) return []
  const handledLocals = new Set(handledKeys.map(normalizeAttrLocal))
  const out: SsisPropertyDescriptor[] = []
  for (const [key, value] of Object.entries(attrs).sort(([a], [b]) => a.localeCompare(b))) {
    if (key.toLowerCase().startsWith('xmlns') || isSensitivePropertyKey(key)) continue
    const local = normalizeAttrLocal(key)
    if (handledLocals.has(local) || reservedLocals.has(local)) continue
    out.push({
      id: `customAttr:${key}`,
      xmlKey: key,
      label: key,
      category: 'Custom Attributes',
      type: 'string',
      value,
      description: `Custom XML attribute '${key}' preserved losslessly on save.`,
      isCustom: true
    })
  }
  return out
}

const protectionLevelOptions: readonly SsisPropertyOption[] = [
  { value: 'DontSaveSensitive', label: 'DontSaveSensitive' },
  { value: 'EncryptSensitiveWithUserKey', label: 'EncryptSensitiveWithUserKey' },
  { value: 'EncryptSensitiveWithPassword', label: 'EncryptSensitiveWithPassword' },
  { value: 'EncryptAllWithPassword', label: 'EncryptAllWithPassword' },
  { value: 'EncryptAllWithUserKey', label: 'EncryptAllWithUserKey' },
  { value: 'ServerStorage', label: 'ServerStorage' }
]

const targetServerVersionOptions: readonly SsisPropertyOption[] = [
  { value: 'SQLServer2019', label: 'SQL Server 2019 (15.0)' },
  { value: 'SQLServer2022', label: 'SQL Server 2022 (16.0)' },
  { value: 'SQLServer2025', label: 'SQL Server 2025 (17.0)' }
]

const deploymentModelOptions: readonly SsisPropertyOption[] = [
  { value: 'Project', label: 'Project Deployment Model' },
  { value: 'Package', label: 'Package Deployment Model' }
]

const constraintValueOptions: readonly SsisPropertyOption[] = [
  { value: 'Success', label: 'Success' },
  { value: 'Failure', label: 'Failure' },
  { value: 'Completion', label: 'Completion' }
]

const constraintEvalOpOptions: readonly SsisPropertyOption[] = [
  { value: 'Constraint', label: 'Constraint' },
  { value: 'Expression', label: 'Expression' },
  { value: 'ExpressionAndConstraint', label: 'Expression and Constraint' },
  { value: 'ExpressionOrConstraint', label: 'Expression or Constraint' }
]

const logicalAndOptions: readonly SsisPropertyOption[] = [
  { value: 'True', label: 'Logical AND (All constraints must evaluate to True)' },
  { value: 'False', label: 'Logical OR (One constraint must evaluate to True)' }
]

// ============================================================================
// 1. Project (`.dtproj`) Adapter
// ============================================================================

export function buildProjectPropertyDescriptors(project: SsisProjectPropertiesDto): readonly SsisPropertyDescriptor[] {
  const configOptions: readonly SsisPropertyOption[] = project.configurations.length > 0
    ? project.configurations.map(c => ({ value: c.name, label: c.name }))
    : [{ value: project.activeConfiguration || 'Development', label: project.activeConfiguration || 'Development' }]

  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'project:name',
      xmlKey: 'SSIS:Property[Name]',
      label: 'Name',
      category: 'General',
      type: 'readonly',
      value: project.name,
      readOnly: true,
      description: 'SSIS project name defined in the .dtproj manifest.'
    },
    {
      id: 'project:projectGuid',
      xmlKey: 'ProjectGuid',
      label: 'ProjectGuid',
      category: 'General',
      type: 'readonly',
      value: project.projectGuid,
      readOnly: true,
      description: 'Unique project identifier shared with the Visual Studio solution file.'
    },
    {
      id: 'project:description',
      xmlKey: 'SSIS:Property[Description]',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: project.description,
      defaultValue: '',
      readOnly: project.locked,
      description: 'Optional description of this SSIS project.'
    },
    {
      id: 'project:deploymentModel',
      xmlKey: 'DeploymentModel',
      label: 'DeploymentModel',
      category: 'General',
      type: 'enum',
      value: project.deploymentModel,
      defaultValue: 'Project',
      options: deploymentModelOptions,
      readOnly: project.locked,
      description: 'SSIS project deployment model (Project Deployment Model uses .ispac & SSISDB).'
    },
    {
      id: 'project:targetServerVersion',
      xmlKey: 'TargetServerVersion',
      label: 'TargetServerVersion',
      category: 'Build & Target',
      type: 'enum',
      value: project.targetServerVersion,
      defaultValue: 'SQLServer2022',
      options: targetServerVersionOptions,
      readOnly: project.locked,
      description: 'Target SQL Server Integration Services runtime version.'
    },
    {
      id: 'project:activeConfiguration',
      xmlKey: 'Configuration/Name',
      label: 'ActiveConfiguration',
      category: 'Build & Target',
      type: 'enum',
      value: project.activeConfiguration,
      defaultValue: configOptions[0]?.value ?? 'Development',
      options: configOptions,
      readOnly: project.locked,
      description: 'Active build configuration in the .dtproj file.'
    },
    {
      id: 'project:productVersion',
      xmlKey: 'ProductVersion',
      label: 'ProductVersion',
      category: 'Build & Target',
      type: 'readonly',
      value: project.productVersion,
      readOnly: true,
      description: 'SSIS tooling product version recorded in the project file.'
    },
    {
      id: 'project:schemaVersion',
      xmlKey: 'SchemaVersion',
      label: 'SchemaVersion',
      category: 'Build & Target',
      type: 'readonly',
      value: project.schemaVersion,
      readOnly: true,
      description: 'Project file schema version.'
    },
    {
      id: 'project:protectionLevel',
      xmlKey: 'SSIS:ProtectionLevel',
      label: 'ProtectionLevel',
      category: 'Security',
      type: 'enum',
      value: project.protectionLevel,
      defaultValue: 'DontSaveSensitive',
      options: protectionLevelOptions,
      readOnly: project.locked,
      description: 'Controls how sensitive values (passwords, encrypted parameters) are protected across the project.'
    }
  ]

  for (const [key, value] of Object.entries(project.properties).sort(([a], [b]) => a.localeCompare(b))) {
    if (isSensitiveProjectPropertyKey(key) || managedProjectPropertyKeys.has(key.toLowerCase())) continue
    descriptors.push({
      id: `projectProp:${key}`,
      xmlKey: `SSIS:Property[${key}]`,
      label: key,
      category: 'Custom Project Properties',
      type: 'string',
      value,
      readOnly: project.locked,
      isCustom: true,
      description: `Custom <SSIS:Property> entry '${key}' in .dtproj.`
    })
  }

  return descriptors
}

export function applyProjectPropertyChange(
  project: SsisProjectPropertiesDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisProjectPropertiesDto {
  if (descriptorId === 'project:description') {
    return { ...project, description: nextValue ?? '' }
  }
  if (descriptorId === 'project:deploymentModel') {
    if (nextValue === 'Project' || nextValue === 'Package') {
      return { ...project, deploymentModel: nextValue }
    }
    return project
  }
  if (descriptorId === 'project:targetServerVersion') {
    if ((ssisTargetVersions as readonly string[]).includes(nextValue ?? '')) {
      const tsv = nextValue as SsisTargetServerVersion
      return {
        ...project,
        targetServerVersion: tsv,
        configurations: project.configurations.map(cfg =>
          cfg.name.toLowerCase() === project.activeConfiguration.toLowerCase()
            ? { ...cfg, targetServerVersion: tsv }
            : cfg
        )
      }
    }
    return project
  }
  if (descriptorId === 'project:activeConfiguration') {
    const match = project.configurations.find(c => c.name.toLowerCase() === (nextValue ?? '').trim().toLowerCase())
    if (!match) return project
    return {
      ...project,
      activeConfiguration: match.name,
      targetServerVersion: match.targetServerVersion
    }
  }
  if (descriptorId === 'project:protectionLevel') {
    if ((ssisProtectionLevels as readonly string[]).includes(nextValue ?? '')) {
      const pl = nextValue as SsisProtectionLevel
      return {
        ...project,
        protectionLevel: pl,
        requiresPassword: pl === 'EncryptSensitiveWithPassword' || pl === 'EncryptAllWithPassword',
        configurations: project.configurations.map(cfg => ({ ...cfg, protectionLevel: pl }))
      }
    }
    return project
  }
  if (descriptorId.startsWith('projectProp:')) {
    const key = descriptorId.slice('projectProp:'.length)
    if (isSensitiveProjectPropertyKey(key) || managedProjectPropertyKeys.has(key.toLowerCase())) return project
    const nextProps = { ...project.properties }
    if (nextValue === undefined) {
      delete nextProps[key]
    } else {
      nextProps[key] = nextValue
    }
    return { ...project, properties: nextProps }
  }
  return project
}

export function addCustomProjectProperty(
  project: SsisProjectPropertiesDto,
  key: string,
  value: string
): SsisProjectPropertiesDto {
  const err = validateCustomProjectPropertyKey(key, project.properties)
  if (err) throw new Error(err)
  return {
    ...project,
    properties: { ...project.properties, [key.trim()]: value }
  }
}

export function removeCustomProjectProperty(
  project: SsisProjectPropertiesDto,
  key: string
): SsisProjectPropertiesDto {
  const nextProps = { ...project.properties }
  delete nextProps[key]
  return { ...project, properties: nextProps }
}

// ============================================================================
// 2. Package (`.dtsx`) Adapter
// ============================================================================

export interface PackagePropertyDescriptorOptions {
  readonly projectProtectionLevel?: SsisProtectionLevel
}

export function buildPackagePropertyDescriptors(
  pkg: SsisPackagePropertiesDto,
  options?: PackagePropertyDescriptorOptions
): readonly SsisPropertyDescriptor[] {
  const protectionDriftWarning = options?.projectProtectionLevel && options.projectProtectionLevel !== pkg.protectionLevel
    ? `Differs from project ProtectionLevel (${options.projectProtectionLevel}) [SSIS007].`
    : undefined

  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'pkg:objectName',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: pkg.objectName,
      description: 'Logical package name (DTS:ObjectName). To rename the .dtsx file, use Rename in Solution Explorer.'
    },
    {
      id: 'pkg:description',
      xmlKey: 'DTS:Description',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: pkg.description ?? '',
      defaultValue: '',
      supportsExpression: true,
      expressionName: 'Description',
      expression: findExpression(pkg.propertyExpressions, 'Description'),
      description: 'Optional package description.'
    },
    {
      id: 'pkg:localeId',
      xmlKey: 'DTS:LocaleID',
      label: 'LocaleID',
      category: 'General',
      type: 'number',
      value: pkg.localeId !== undefined ? String(pkg.localeId) : '1033',
      defaultValue: '1033',
      min: 0,
      max: 0x7FFFFFFF,
      supportsExpression: true,
      expressionName: 'LocaleID',
      expression: findExpression(pkg.propertyExpressions, 'LocaleID'),
      description: 'Windows LCID locale identifier used for formatting and comparisons (1033 = en-US).'
    },
    {
      id: 'pkg:versionBuild',
      xmlKey: 'DTS:VersionBuild',
      label: 'VersionBuild',
      category: 'General',
      type: 'number',
      value: pkg.versionBuild !== undefined ? String(pkg.versionBuild) : '0',
      defaultValue: '0',
      min: 0,
      max: 0x7FFFFFFF,
      description: 'Build revision number for this package.'
    },
    {
      id: 'pkg:versionGuid',
      xmlKey: 'DTS:VersionGUID',
      label: 'VersionGUID',
      category: 'General',
      type: 'readonly',
      value: pkg.versionGuid ?? '',
      readOnly: true,
      description: 'GUID uniquely identifying this package version.'
    },
    {
      id: 'pkg:creatorName',
      xmlKey: 'DTS:CreatorName',
      label: 'CreatorName',
      category: 'General',
      type: 'readonly',
      value: pkg.creatorName ?? '',
      readOnly: true,
      description: 'User who originally created the package.'
    },
    {
      id: 'pkg:creationDate',
      xmlKey: 'DTS:CreationDate',
      label: 'CreationDate',
      category: 'General',
      type: 'readonly',
      value: pkg.creationDate ?? '',
      readOnly: true,
      description: 'Timestamp when the package was created.'
    },
    {
      id: 'pkg:dtsId',
      xmlKey: 'DTS:DTSID',
      label: 'DTSID',
      category: 'General',
      type: 'readonly',
      value: pkg.dtsId ?? '',
      readOnly: true,
      description: 'Unique SSIS DTSID GUID for this package.'
    },
    {
      id: 'pkg:maxConcurrentExecutables',
      xmlKey: 'DTS:MaxConcurrentExecutables',
      label: 'MaxConcurrentExecutables',
      category: 'Execution',
      type: 'number',
      value: pkg.maxConcurrentExecutables !== undefined ? String(pkg.maxConcurrentExecutables) : '-1',
      defaultValue: '-1',
      min: -1,
      max: 1024,
      supportsExpression: true,
      expressionName: 'MaxConcurrentExecutables',
      expression: findExpression(pkg.propertyExpressions, 'MaxConcurrentExecutables'),
      description: 'Maximum executables that can run in parallel (-1 = processor count + 2).'
    },
    {
      id: 'pkg:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'Execution',
      type: 'boolean',
      value: normalizeBoolString(pkg.delayValidation, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DelayValidation',
      expression: findExpression(pkg.propertyExpressions, 'DelayValidation'),
      description: 'Delays package validation until runtime.'
    },
    {
      id: 'pkg:disableEventHandlers',
      xmlKey: 'DTS:DisableEventHandlers',
      label: 'DisableEventHandlers',
      category: 'Execution',
      type: 'boolean',
      value: normalizeBoolString(pkg.disableEventHandlers, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DisableEventHandlers',
      expression: findExpression(pkg.propertyExpressions, 'DisableEventHandlers'),
      description: 'Prevents event handlers on this package from firing.'
    },
    ...standardPackageAttributeSpecs.map(spec => descriptorFromAttributeSpec(spec, pkg.attributes, pkg.propertyExpressions)),
    {
      id: 'pkg:protectionLevel',
      xmlKey: 'DTS:ProtectionLevel',
      label: 'ProtectionLevel',
      category: 'Security',
      type: 'enum',
      value: pkg.protectionLevel,
      defaultValue: 'DontSaveSensitive',
      options: protectionLevelOptions,
      ...(protectionDriftWarning ? { warning: protectionDriftWarning } : {}),
      description: 'Controls how sensitive information is encrypted or stripped in this package.'
    },
    ...buildCustomAttributeDescriptors(
      pkg.attributes,
      standardPackageAttributeSpecs.map(s => s.key),
      reservedPackageRootAttrLocals
    )
  ]

  return descriptors
}

export function applyPackagePropertyChange(
  pkg: SsisPackagePropertiesDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisPackagePropertiesDto {
  if (descriptorId === 'pkg:objectName') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...pkg, objectName: trimmed } : pkg
  }
  if (descriptorId === 'pkg:description') {
    return nextValue ? { ...pkg, description: nextValue } : { ...pkg, description: undefined }
  }
  if (descriptorId === 'pkg:localeId') {
    if (nextValue === undefined || nextValue.trim() === '') return { ...pkg, localeId: 1033 }
    const parsed = Number.parseInt(nextValue, 10)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0x7FFFFFFF) return pkg
    return { ...pkg, localeId: parsed }
  }
  if (descriptorId === 'pkg:versionBuild') {
    if (nextValue === undefined || nextValue.trim() === '') return { ...pkg, versionBuild: 0 }
    const parsed = Number.parseInt(nextValue, 10)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0x7FFFFFFF) return pkg
    return { ...pkg, versionBuild: parsed }
  }
  if (descriptorId === 'pkg:maxConcurrentExecutables') {
    if (nextValue === undefined || nextValue.trim() === '') return { ...pkg, maxConcurrentExecutables: -1 }
    const parsed = Number.parseInt(nextValue, 10)
    if (!Number.isFinite(parsed) || parsed < -1 || parsed > 1024) return pkg
    return { ...pkg, maxConcurrentExecutables: parsed }
  }
  if (descriptorId === 'pkg:delayValidation') {
    return { ...pkg, delayValidation: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'pkg:disableEventHandlers') {
    return { ...pkg, disableEventHandlers: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'pkg:protectionLevel') {
    if ((ssisProtectionLevels as readonly string[]).includes(nextValue ?? '')) {
      return { ...pkg, protectionLevel: nextValue as SsisProtectionLevel }
    }
    return pkg
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = standardPackageAttributeSpecs.find(s => s.key === key)
    if (!spec) return pkg
    const canonicalDefault = canonicalDefaultOfSpec(spec)
    const normalized = nextValue === undefined
      ? undefined
      : spec.type === 'boolean'
        ? normalizeBoolString(nextValue, canonicalDefault)
        : spec.type === 'enum' && spec.options
          ? normalizeEnumValue(nextValue, parseOptions(spec.options)!, canonicalDefault)
          : nextValue.trim()
    const effective = normalized === undefined || normalized === '' || normalized.toLowerCase() === canonicalDefault.toLowerCase()
      ? undefined
      : normalized
    return { ...pkg, attributes: setOrDeleteAttr(pkg.attributes, key, effective) }
  }
  if (descriptorId.startsWith('customAttr:')) {
    const key = descriptorId.slice('customAttr:'.length)
    if (!isValidXmlAttributeKey(key, reservedPackageRootAttrLocals)) return pkg
    return { ...pkg, attributes: setOrDeleteAttr(pkg.attributes, key, nextValue) }
  }
  return pkg
}

export function applyPackageExpressionChange(
  pkg: SsisPackagePropertiesDto,
  expressionName: string,
  nextExpression: string | undefined
): SsisPackagePropertiesDto {
  return {
    ...pkg,
    propertyExpressions: upsertPropertyExpression(pkg.propertyExpressions, expressionName, nextExpression)
  }
}

export function addCustomPackageAttribute(
  pkg: SsisPackagePropertiesDto,
  key: string,
  value: string
): SsisPackagePropertiesDto {
  const err = validateCustomAttributeKey(key, 'package', pkg.attributes)
  if (err) throw new Error(err)
  return { ...pkg, attributes: setOrDeleteAttr(pkg.attributes, key.trim(), value) }
}

export function removeCustomPackageAttribute(
  pkg: SsisPackagePropertiesDto,
  key: string
): SsisPackagePropertiesDto {
  return { ...pkg, attributes: setOrDeleteAttr(pkg.attributes, key, undefined) }
}

// ============================================================================
// 3. Control Flow Executable (Task / Container) Adapter
// ============================================================================

const allExecutableStandardSpecs: readonly StandardExecutableAttributeSpec[] = [
  ...standardExecutableAttributes,
  extraExecutableDisableEventHandlersSpec
]

export function buildExecutablePropertyDescriptors(exec: SsisExecutableDto): readonly SsisPropertyDescriptor[] {
  const handledAttrKeys: string[] = allExecutableStandardSpecs.map(s => s.key)

  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'exec:objectName',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: exec.objectName,
      supportsExpression: true,
      expressionName: 'Name',
      expression: findExpression(exec.propertyExpressions, 'Name', 'ObjectName'),
      description: 'Display name of this Control Flow task or container.'
    },
    {
      id: 'exec:description',
      xmlKey: 'DTS:Description',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: exec.description ?? '',
      defaultValue: '',
      supportsExpression: true,
      expressionName: 'Description',
      expression: findExpression(exec.propertyExpressions, 'Description'),
      description: 'Optional description of this task or container.'
    },
    {
      id: 'exec:disabled',
      xmlKey: 'DTS:Disabled',
      label: 'Disabled',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(exec.disabled, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'Disable',
      expression: findExpression(exec.propertyExpressions, 'Disable', 'Disabled'),
      description: 'When True, this executable is skipped during package execution.'
    },
    {
      id: 'exec:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(exec.delayValidation, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DelayValidation',
      expression: findExpression(exec.propertyExpressions, 'DelayValidation'),
      description: 'Delays validation of this executable until runtime.'
    },
    {
      id: 'exec:creationName',
      xmlKey: 'DTS:CreationName',
      label: 'CreationName',
      category: 'General',
      type: 'readonly',
      value: exec.creationName,
      readOnly: true,
      description: 'SSIS runtime class or stock type name for this executable.'
    },
    {
      id: 'exec:dtsId',
      xmlKey: 'DTS:DTSID',
      label: 'DTSID',
      category: 'General',
      type: 'readonly',
      value: exec.dtsId,
      readOnly: true,
      description: 'Unique SSIS DTSID GUID for this executable.'
    },
    ...allExecutableStandardSpecs.map(spec => descriptorFromAttributeSpec(spec, exec.attributes, exec.propertyExpressions))
  ]

  // Task-specific quick properties
  if (exec.kind === 'DataFlow') {
    for (const dfSpec of standardDataFlowTaskAttributes) {
      handledAttrKeys.push(dfSpec.key)
      const raw = getAttrValue(exec.attributes, dfSpec.key)
      const value = dfSpec.type === 'boolean'
        ? normalizeBoolString(raw, dfSpec.defaultValue)
        : (raw !== undefined && raw !== '' ? raw : dfSpec.defaultValue)
      descriptors.push({
        id: `dfTask:${dfSpec.key}`,
        xmlKey: dfSpec.key,
        label: dfSpec.label,
        category: 'Buffer & Engine',
        type: dfSpec.type,
        value,
        defaultValue: dfSpec.defaultValue,
        description: dfSpec.description,
        ...(dfSpec.min !== undefined ? { min: dfSpec.min } : {}),
        ...(dfSpec.max !== undefined ? { max: dfSpec.max } : {}),
        supportsExpression: true,
        expressionName: dfSpec.expressionName,
        expression: findExpression(exec.propertyExpressions, dfSpec.expressionName)
      })
    }
  } else if (exec.kind === 'ExecuteSql' && !exec.hasProtectedObjectData) {
    const parsed = parseExecuteSqlConfigResult(exec.objectDataXml)
    if (parsed.ok) {
      const cfg = parsed.config
      descriptors.push(
        {
          id: 'sqlTask:connection',
          xmlKey: 'SQLTask:Connection',
          label: 'Connection',
          category: 'Task Properties',
          type: 'string',
          value: cfg.connection,
          defaultValue: '',
          supportsExpression: true,
          expressionName: 'Connection',
          expression: findExpression(exec.propertyExpressions, 'Connection'),
          description: 'Connection Manager name or GUID used by Execute SQL Task.'
        },
        {
          id: 'sqlTask:sqlSourceType',
          xmlKey: 'SQLTask:SqlStmtSourceType',
          label: 'SQLSourceType',
          category: 'Task Properties',
          type: 'enum',
          value: cfg.sqlSourceType,
          defaultValue: 'DirectInput',
          options: sqlSourceTypes.map(v => ({ value: v, label: v })),
          description: 'Source of the SQL statement (DirectInput, FileConnection, or Variable).'
        },
        {
          id: 'sqlTask:resultSet',
          xmlKey: 'SQLTask:ResultType',
          label: 'ResultSet',
          category: 'Task Properties',
          type: 'enum',
          value: cfg.resultSet,
          defaultValue: 'None',
          options: sqlResultSetModes.map(v => ({ value: v, label: v })),
          description: 'Expected result set shape returned by the SQL statement.'
        },
        {
          id: 'sqlTask:timeOut',
          xmlKey: 'SQLTask:TimeOut',
          label: 'TimeOut',
          category: 'Task Properties',
          type: 'number',
          value: String(cfg.timeOut),
          defaultValue: '0',
          min: 0,
          max: 86_400,
          supportsExpression: true,
          expressionName: 'TimeOut',
          expression: findExpression(exec.propertyExpressions, 'TimeOut'),
          description: 'Command timeout in seconds (0 = infinite).'
        },
        {
          id: 'sqlTask:bypassPrepare',
          xmlKey: 'SQLTask:BypassPrepare',
          label: 'BypassPrepare',
          category: 'Task Properties',
          type: 'boolean',
          value: normalizeBoolString(cfg.bypassPrepare, 'True'),
          defaultValue: 'True',
          description: 'Skips SQL statement preparation before execution.'
        }
      )
    }
  } else if (exec.kind === 'ForLoop') {
    handledAttrKeys.push('DTS:InitExpression', 'DTS:EvalExpression', 'DTS:AssignExpression')
    const cfg = parseForLoopConfig(exec.attributes)
    descriptors.push(
      {
        id: 'forLoop:initExpression',
        xmlKey: 'DTS:InitExpression',
        label: 'InitExpression',
        category: 'Task Properties',
        type: 'string',
        value: cfg.initExpression,
        defaultValue: '',
        supportsExpression: true,
        expressionName: 'InitExpression',
        expression: findExpression(exec.propertyExpressions, 'InitExpression'),
        description: 'Expression evaluated once before the For Loop starts.'
      },
      {
        id: 'forLoop:evalExpression',
        xmlKey: 'DTS:EvalExpression',
        label: 'EvalExpression',
        category: 'Task Properties',
        type: 'string',
        value: cfg.evalExpression,
        defaultValue: '',
        supportsExpression: true,
        expressionName: 'EvalExpression',
        expression: findExpression(exec.propertyExpressions, 'EvalExpression'),
        description: 'Boolean expression checked before each loop iteration.'
      },
      {
        id: 'forLoop:assignExpression',
        xmlKey: 'DTS:AssignExpression',
        label: 'AssignExpression',
        category: 'Task Properties',
        type: 'string',
        value: cfg.assignExpression,
        defaultValue: '',
        supportsExpression: true,
        expressionName: 'AssignExpression',
        expression: findExpression(exec.propertyExpressions, 'AssignExpression'),
        description: 'Expression evaluated at the end of each loop iteration.'
      }
    )
  }

  descriptors.push(...buildCustomAttributeDescriptors(exec.attributes, handledAttrKeys, reservedExecutableAttrLocals))
  return descriptors
}

export function applyExecutablePropertyChange(
  exec: SsisExecutableDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisExecutableDto {
  if (descriptorId === 'exec:objectName') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...exec, objectName: trimmed } : exec
  }
  if (descriptorId === 'exec:description') {
    return nextValue ? { ...exec, description: nextValue } : { ...exec, description: undefined }
  }
  if (descriptorId === 'exec:disabled') {
    return { ...exec, disabled: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'exec:delayValidation') {
    return { ...exec, delayValidation: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = allExecutableStandardSpecs.find(s => s.key === key)
    if (!spec) return exec
    const canonicalDefault = canonicalDefaultOfSpec(spec)
    const normalized = nextValue === undefined
      ? undefined
      : spec.type === 'boolean'
        ? normalizeBoolString(nextValue, canonicalDefault)
        : spec.type === 'enum' && spec.options
          ? normalizeEnumValue(nextValue, parseOptions(spec.options)!, canonicalDefault)
          : nextValue.trim()
    const effective = normalized === undefined || normalized === '' || normalized.toLowerCase() === canonicalDefault.toLowerCase()
      ? undefined
      : normalized
    return { ...exec, attributes: setOrDeleteAttr(exec.attributes, key, effective) }
  }
  if (descriptorId.startsWith('dfTask:')) {
    const key = descriptorId.slice('dfTask:'.length)
    const spec = standardDataFlowTaskAttributes.find(s => s.key === key)
    if (!spec) return exec
    const normalized = nextValue === undefined
      ? undefined
      : spec.type === 'boolean'
        ? normalizeBoolString(nextValue, spec.defaultValue)
        : nextValue.trim()
    const effective = normalized === undefined || normalized === '' || normalized.toLowerCase() === spec.defaultValue.toLowerCase()
      ? undefined
      : normalized
    return { ...exec, attributes: setOrDeleteAttr(exec.attributes, key, effective) }
  }
  if (descriptorId.startsWith('sqlTask:') && !exec.hasProtectedObjectData) {
    const parsed = parseExecuteSqlConfigResult(exec.objectDataXml)
    if (!parsed.ok) return exec
    const cfg = parsed.config
    let nextCfg = cfg
    if (descriptorId === 'sqlTask:connection') {
      nextCfg = { ...cfg, connection: nextValue ?? '' }
    } else if (descriptorId === 'sqlTask:sqlSourceType' && (sqlSourceTypes as readonly string[]).includes(nextValue ?? '')) {
      nextCfg = { ...cfg, sqlSourceType: nextValue as SqlSourceType }
    } else if (descriptorId === 'sqlTask:resultSet' && (sqlResultSetModes as readonly string[]).includes(nextValue ?? '')) {
      nextCfg = { ...cfg, resultSet: nextValue as SqlResultSetMode }
    } else if (descriptorId === 'sqlTask:timeOut') {
      const parsedNum = Number.parseInt(nextValue ?? '0', 10)
      nextCfg = { ...cfg, timeOut: Number.isFinite(parsedNum) && parsedNum >= 0 ? parsedNum : 0 }
    } else if (descriptorId === 'sqlTask:bypassPrepare') {
      nextCfg = { ...cfg, bypassPrepare: parseBoolString(nextValue ?? 'True') }
    }
    return { ...exec, objectDataXml: serializeExecuteSqlConfig(nextCfg) }
  }
  if (descriptorId.startsWith('forLoop:')) {
    const cfg = parseForLoopConfig(exec.attributes)
    const nextCfg = {
      ...cfg,
      ...(descriptorId === 'forLoop:initExpression' ? { initExpression: nextValue ?? '' } : {}),
      ...(descriptorId === 'forLoop:evalExpression' ? { evalExpression: nextValue ?? '' } : {}),
      ...(descriptorId === 'forLoop:assignExpression' ? { assignExpression: nextValue ?? '' } : {})
    }
    return { ...exec, attributes: applyForLoopConfig(exec.attributes, nextCfg) }
  }
  if (descriptorId.startsWith('customAttr:')) {
    const key = descriptorId.slice('customAttr:'.length)
    if (!isValidXmlAttributeKey(key, reservedExecutableAttrLocals)) return exec
    return { ...exec, attributes: setOrDeleteAttr(exec.attributes, key, nextValue) }
  }
  return exec
}

export function applyExecutableExpressionChange(
  exec: SsisExecutableDto,
  expressionName: string,
  nextExpression: string | undefined
): SsisExecutableDto {
  return {
    ...exec,
    propertyExpressions: upsertPropertyExpression(exec.propertyExpressions, expressionName, nextExpression)
  }
}

export function addCustomExecutableAttribute(
  exec: SsisExecutableDto,
  key: string,
  value: string
): SsisExecutableDto {
  const err = validateCustomAttributeKey(key, 'executable', exec.attributes)
  if (err) throw new Error(err)
  return { ...exec, attributes: setOrDeleteAttr(exec.attributes, key.trim(), value) }
}

export function removeCustomExecutableAttribute(
  exec: SsisExecutableDto,
  key: string
): SsisExecutableDto {
  return { ...exec, attributes: setOrDeleteAttr(exec.attributes, key, undefined) }
}

// ============================================================================
// 4. Multi-Select Executable Intersection Adapter (2+ Tasks/Containers)
// ============================================================================

const multiExecutableCommonIds: readonly string[] = [
  'exec:disabled',
  'exec:delayValidation',
  'attr:DTS:MaxErrorCount',
  'attr:DTS:FailPackageOnFailure',
  'attr:DTS:FailParentOnFailure',
  'attr:DTS:ForceExecutionResult',
  'attr:DTS:DisableEventHandlers',
  'attr:DTS:TransactionOption',
  'attr:DTS:IsolationLevel'
]

export function buildMultiExecutablePropertyDescriptors(
  execs: readonly SsisExecutableDto[]
): readonly SsisPropertyDescriptor[] {
  if (execs.length === 0) return []
  if (execs.length === 1) return buildExecutablePropertyDescriptors(execs[0]!)

  const perExecMaps = execs.map(e => {
    const map = new Map<string, SsisPropertyDescriptor>()
    for (const d of buildExecutablePropertyDescriptors(e)) map.set(d.id, d)
    return map
  })

  const out: SsisPropertyDescriptor[] = []
  for (const id of multiExecutableCommonIds) {
    const first = perExecMaps[0]!.get(id)
    if (!first) continue
    let allSame = true
    let allSameExpr = true
    const firstExpr = first.expression ?? ''
    for (let i = 1; i < perExecMaps.length; i++) {
      const other = perExecMaps[i]!.get(id)
      if (!other || other.value !== first.value) allSame = false
      if ((other?.expression ?? '') !== firstExpr) allSameExpr = false
    }
    out.push({
      ...first,
      value: allSame ? first.value : '',
      isMixed: !allSame,
      ...(allSameExpr && firstExpr ? { expression: firstExpr } : { expression: undefined })
    })
  }

  return out
}

export function applyMultiExecutablePropertyChange(
  execs: readonly SsisExecutableDto[],
  descriptorId: string,
  nextValue: string | undefined
): readonly SsisExecutableDto[] {
  if (!multiExecutableCommonIds.includes(descriptorId)) return execs
  return execs.map(exec => applyExecutablePropertyChange(exec, descriptorId, nextValue))
}

// ============================================================================
// 5. Precedence Constraint Adapter
// ============================================================================

export function buildConstraintPropertyDescriptors(pc: SsisPrecedenceConstraintDto): readonly SsisPropertyDescriptor[] {
  return [
    {
      id: 'pc:objectName',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: pc.objectName,
      description: 'Name of this precedence constraint.'
    },
    {
      id: 'pc:disabled',
      xmlKey: 'DTS:Disabled',
      label: 'Disabled',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(pc.disabled, 'False'),
      defaultValue: 'False',
      description: 'When True, this precedence constraint is ignored during execution.'
    },
    {
      id: 'pc:fromRefId',
      xmlKey: 'DTS:From',
      label: 'From',
      category: 'General',
      type: 'readonly',
      value: pc.fromRefId,
      readOnly: true,
      description: 'Upstream executable RefId.'
    },
    {
      id: 'pc:toRefId',
      xmlKey: 'DTS:To',
      label: 'To',
      category: 'General',
      type: 'readonly',
      value: pc.toRefId,
      readOnly: true,
      description: 'Downstream executable RefId.'
    },
    {
      id: 'pc:evalOp',
      xmlKey: 'DTS:EvalOp',
      label: 'EvaluationOperation',
      category: 'Evaluation',
      type: 'enum',
      value: pc.evalOp,
      defaultValue: 'Constraint',
      options: constraintEvalOpOptions,
      description: 'Determines whether execution result, expression, or both control the downstream task.'
    },
    {
      id: 'pc:value',
      xmlKey: 'DTS:Value',
      label: 'Value',
      category: 'Evaluation',
      type: 'enum',
      value: pc.value,
      defaultValue: 'Success',
      options: constraintValueOptions,
      description: 'Required execution outcome of the upstream executable (Success, Failure, or Completion).'
    },
    {
      id: 'pc:expression',
      xmlKey: 'DTS:Expression',
      label: 'Expression',
      category: 'Evaluation',
      type: 'string',
      value: pc.expression ?? '',
      defaultValue: '',
      supportsExpression: true,
      expressionName: 'Expression',
      ...(pc.expression ? { expression: pc.expression } : {}),
      description: 'Boolean SSIS expression evaluated when EvaluationOperation uses Expression.'
    },
    {
      id: 'pc:logicalAnd',
      xmlKey: 'DTS:LogicalAnd',
      label: 'LogicalAnd',
      category: 'Evaluation',
      type: 'enum',
      value: normalizeBoolString(pc.logicalAnd, 'True'),
      defaultValue: 'True',
      options: logicalAndOptions,
      description: 'How multiple constraints entering the same target combine (Logical AND vs Logical OR).'
    }
  ]
}

export function applyConstraintPropertyChange(
  pc: SsisPrecedenceConstraintDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisPrecedenceConstraintDto {
  if (descriptorId === 'pc:objectName') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...pc, objectName: trimmed } : pc
  }
  if (descriptorId === 'pc:disabled') {
    return { ...pc, disabled: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'pc:value' && (ssisConstraintValues as readonly string[]).includes(nextValue ?? '')) {
    return { ...pc, value: nextValue as SsisConstraintValue }
  }
  if (descriptorId === 'pc:evalOp' && (ssisConstraintEvalOps as readonly string[]).includes(nextValue ?? '')) {
    return { ...pc, evalOp: nextValue as SsisConstraintEvalOp }
  }
  if (descriptorId === 'pc:expression') {
    const trimmed = nextValue?.trim() ?? ''
    return trimmed ? { ...pc, expression: nextValue } : { ...pc, expression: undefined }
  }
  if (descriptorId === 'pc:logicalAnd') {
    return { ...pc, logicalAnd: parseBoolString(nextValue ?? 'True') }
  }
  return pc
}

// ============================================================================
// 6. Event Handler Adapter
// ============================================================================

export function buildEventHandlerPropertyDescriptors(eh: SsisEventHandlerDto): readonly SsisPropertyDescriptor[] {
  return [
    {
      id: 'eh:eventName',
      xmlKey: 'DTS:EventName',
      label: 'EventName',
      category: 'General',
      type: 'readonly',
      value: eh.eventName,
      readOnly: true,
      description: 'SSIS runtime event handled by this event handler.'
    },
    {
      id: 'eh:disabled',
      xmlKey: 'DTS:Disabled',
      label: 'Disabled',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(eh.disabled, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'Disable',
      expression: findExpression(eh.propertyExpressions, 'Disable', 'Disabled'),
      description: 'Disables this event handler.'
    },
    {
      id: 'eh:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(eh.delayValidation ?? false, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DelayValidation',
      expression: findExpression(eh.propertyExpressions, 'DelayValidation'),
      description: 'Delays validation of tasks inside this event handler until runtime.'
    },
    {
      id: 'eh:dtsId',
      xmlKey: 'DTS:DTSID',
      label: 'DTSID',
      category: 'General',
      type: 'readonly',
      value: eh.dtsId,
      readOnly: true,
      description: 'Unique SSIS DTSID GUID for this event handler.'
    },
    ...standardExecutableAttributes.map(spec => descriptorFromAttributeSpec(spec, eh.attributes, eh.propertyExpressions)),
    ...buildCustomAttributeDescriptors(
      eh.attributes,
      standardExecutableAttributes.map(s => s.key),
      reservedEventHandlerAttrLocals
    )
  ]
}

export function applyEventHandlerPropertyChange(
  eh: SsisEventHandlerDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisEventHandlerDto {
  if (descriptorId === 'eh:disabled') {
    return { ...eh, disabled: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'eh:delayValidation') {
    return { ...eh, delayValidation: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = standardExecutableAttributes.find(s => s.key === key)
    if (!spec) return eh
    const canonicalDefault = canonicalDefaultOfSpec(spec)
    const normalized = nextValue === undefined
      ? undefined
      : spec.type === 'boolean'
        ? normalizeBoolString(nextValue, canonicalDefault)
        : spec.type === 'enum' && spec.options
          ? normalizeEnumValue(nextValue, parseOptions(spec.options)!, canonicalDefault)
          : nextValue.trim()
    const effective = normalized === undefined || normalized === '' || normalized.toLowerCase() === canonicalDefault.toLowerCase()
      ? undefined
      : normalized
    return { ...eh, attributes: setOrDeleteAttr(eh.attributes, key, effective) }
  }
  if (descriptorId.startsWith('customAttr:')) {
    const key = descriptorId.slice('customAttr:'.length)
    if (!isValidXmlAttributeKey(key, reservedEventHandlerAttrLocals)) return eh
    return { ...eh, attributes: setOrDeleteAttr(eh.attributes, key, nextValue) }
  }
  return eh
}

export function applyEventHandlerExpressionChange(
  eh: SsisEventHandlerDto,
  expressionName: string,
  nextExpression: string | undefined
): SsisEventHandlerDto {
  return {
    ...eh,
    propertyExpressions: upsertPropertyExpression(eh.propertyExpressions, expressionName, nextExpression)
  }
}

export function addCustomEventHandlerAttribute(
  eh: SsisEventHandlerDto,
  key: string,
  value: string
): SsisEventHandlerDto {
  const err = validateCustomAttributeKey(key, 'eventHandler', eh.attributes)
  if (err) throw new Error(err)
  return { ...eh, attributes: setOrDeleteAttr(eh.attributes, key.trim(), value) }
}

export function removeCustomEventHandlerAttribute(
  eh: SsisEventHandlerDto,
  key: string
): SsisEventHandlerDto {
  return { ...eh, attributes: setOrDeleteAttr(eh.attributes, key, undefined) }
}

// ============================================================================
// 7. Data Flow Component Adapter
// ============================================================================

function inferDataFlowPropertyType(prop: SsisDataFlowPropertyDto): SsisPropertyValueType {
  if (prop.isSensitive) return 'secret'
  if (prop.isReadOnly) return 'readonly'
  const dt = (prop.dataType ?? '').toLowerCase()
  if (dt.includes('boolean') || dt === 'bool') return 'boolean'
  if (dt.includes('int') || dt.includes('double') || dt.includes('decimal') || dt.includes('single') || dt.includes('byte')) {
    return 'number'
  }
  return 'string'
}

export function buildDataFlowComponentPropertyDescriptors(
  comp: SsisDataFlowComponentDto
): readonly SsisPropertyDescriptor[] {
  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'dfComp:name',
      xmlKey: 'component/@name',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: comp.name,
      description: 'Display name of this Data Flow component.'
    },
    {
      id: 'dfComp:description',
      xmlKey: 'component/@description',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: comp.description ?? '',
      defaultValue: '',
      description: 'Optional description of this Data Flow component.'
    },
    {
      id: 'dfComp:componentClassId',
      xmlKey: 'component/@componentClassID',
      label: 'ComponentClassID',
      category: 'General',
      type: 'readonly',
      value: comp.componentClassId,
      readOnly: true,
      description: 'SSIS pipeline component class identifier.'
    },
    {
      id: 'dfComp:role',
      xmlKey: 'Role',
      label: 'Role',
      category: 'General',
      type: 'readonly',
      value: comp.role,
      readOnly: true,
      description: 'Pipeline role (Source, Transform, or Destination).'
    }
  ]

  for (const prop of comp.properties ?? []) {
    const type = inferDataFlowPropertyType(prop)
    descriptors.push({
      id: `dfProp:${prop.name}`,
      xmlKey: `property[@name="${prop.name}"]`,
      label: prop.name,
      category: 'Component Properties',
      type,
      value: prop.isSensitive
        ? ''
        : type === 'boolean'
          ? normalizeBoolString(prop.value, 'False')
          : (prop.value ?? ''),
      readOnly: Boolean(prop.isReadOnly || prop.isSensitive),
      ...(prop.isSensitive ? { hasSecret: true } : {}),
      description: prop.description || `Component property '${prop.name}' (${prop.dataType ?? 'System.String'}).`
    })
  }

  return descriptors
}

export function applyDataFlowComponentPropertyChange(
  comp: SsisDataFlowComponentDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisDataFlowComponentDto {
  if (descriptorId === 'dfComp:name') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...comp, name: trimmed } : comp
  }
  if (descriptorId === 'dfComp:description') {
    return nextValue ? { ...comp, description: nextValue } : { ...comp, description: undefined }
  }
  if (descriptorId.startsWith('dfProp:')) {
    const propName = descriptorId.slice('dfProp:'.length)
    const existing = comp.properties ?? []
    let changed = false
    const nextProps = existing.map(p => {
      if (p.name !== propName || p.isSensitive || p.isReadOnly) return p
      changed = true
      const dt = (p.dataType ?? '').toLowerCase()
      const val = dt.includes('boolean') || dt === 'bool'
        ? (parseBoolString(nextValue ?? 'False') ? 'true' : 'false')
        : (nextValue ?? '')
      return { ...p, value: val }
    })
    return changed ? { ...comp, properties: nextProps } : comp
  }
  return comp
}

// ============================================================================
// 8. Data Flow Path Adapter
// ============================================================================

export interface DataFlowPathPropertyOptions {
  readonly hasLiveDataViewer?: boolean
}

export function buildDataFlowPathPropertyDescriptors(
  path: SsisDataFlowPathDto,
  options?: DataFlowPathPropertyOptions
): readonly SsisPropertyDescriptor[] {
  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'dfPath:name',
      xmlKey: 'path/@name',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: path.name,
      description: 'Display name of this Data Flow path.'
    },
    {
      id: 'dfPath:start',
      xmlKey: 'path/@startId',
      label: 'Start',
      category: 'General',
      type: 'readonly',
      value: path.sourceOutputName || path.startId,
      readOnly: true,
      description: 'Upstream component output feeding this path.'
    },
    {
      id: 'dfPath:end',
      xmlKey: 'path/@endId',
      label: 'End',
      category: 'General',
      type: 'readonly',
      value: path.targetInputName || path.endId,
      readOnly: true,
      description: 'Downstream component input receiving this path.'
    },
    {
      id: 'dfPath:isErrorOutput',
      xmlKey: 'isErrorOutput',
      label: 'ErrorOutput',
      category: 'General',
      type: 'readonly',
      value: path.isErrorOutput ? 'True' : 'False',
      readOnly: true,
      description: 'Indicates whether this path carries redirected error rows.'
    }
  ]

  if (path.conditionExpression) {
    descriptors.push({
      id: 'dfPath:conditionExpression',
      xmlKey: 'ConditionExpression',
      label: 'ConditionExpression',
      category: 'General',
      type: 'readonly',
      value: path.conditionExpression,
      readOnly: true,
      description: 'Conditional Split expression routing rows down this output path.'
    })
  }

  if (options?.hasLiveDataViewer !== undefined) {
    descriptors.push({
      id: 'dfPath:liveDataViewer',
      xmlKey: 'LiveDataViewer',
      label: 'Live Data Viewer',
      category: 'Debugging',
      type: 'boolean',
      value: options.hasLiveDataViewer ? 'True' : 'False',
      defaultValue: 'False',
      description: 'Attach or detach a Live Data Viewer on this Data Flow path during local debugging.'
    })
  }

  return descriptors
}

export function applyDataFlowPathPropertyChange(
  path: SsisDataFlowPathDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisDataFlowPathDto {
  if (descriptorId === 'dfPath:name') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...path, name: trimmed } : path
  }
  return path
}

// ============================================================================
// 9. Connection Manager Adapter
// ============================================================================

function upsertConnStringKey(connectionString: string, keys: readonly string[], nextValue: string): string {
  const parts = connectionString.split(';').filter(p => p.trim().length > 0)
  const lowerKeys = new Set(keys.map(k => k.toLowerCase()))
  let replaced = false
  const out: string[] = []
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      const k = part.slice(0, eq).trim()
      if (lowerKeys.has(k.toLowerCase())) {
        if (!replaced && nextValue.trim().length > 0) {
          out.push(`${k}=${nextValue}`)
          replaced = true
        }
        continue
      }
    }
    out.push(part)
  }
  if (!replaced && nextValue.trim().length > 0) {
    out.push(`${keys[0]!}=${nextValue}`)
  }
  return out.length > 0 ? `${out.join(';')};` : ''
}

export function buildConnectionPropertyDescriptors(
  conn: SsisConnectionManagerView
): readonly SsisPropertyDescriptor[] {
  const exprAllow = new Set((ssisConnectionExpressionProperties[conn.kind] ?? []).map(n => n.toLowerCase()))
  const canExpr = (name: string): boolean => exprAllow.has(name.toLowerCase())

  const descriptors: SsisPropertyDescriptor[] = [
    {
      id: 'conn:name',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'string',
      value: conn.name,
      description: 'Display name of this Connection Manager.'
    },
    {
      id: 'conn:scope',
      xmlKey: 'Scope',
      label: 'Scope',
      category: 'General',
      type: 'readonly',
      value: conn.scope === 'project' ? 'Project' : 'Package',
      readOnly: true,
      description: 'Whether this Connection Manager is shared across the project (.conmgr) or scoped to one package.'
    },
    {
      id: 'conn:creationName',
      xmlKey: 'DTS:CreationName',
      label: 'CreationName',
      category: 'General',
      type: 'readonly',
      value: conn.creationName,
      readOnly: true,
      description: 'SSIS connection provider type (OLEDB, ADO.NET, FLATFILE, HTTP, SMTP, etc.).'
    },
    {
      id: 'conn:description',
      xmlKey: 'DTS:Description',
      label: 'Description',
      category: 'General',
      type: 'string',
      value: conn.description ?? '',
      defaultValue: '',
      supportsExpression: true,
      expressionName: 'Description',
      expression: findExpression(conn.propertyExpressions, 'Description'),
      description: 'Optional description of this Connection Manager.'
    },
    {
      id: 'conn:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(conn.delayValidation, 'False'),
      defaultValue: 'False',
      supportsExpression: true,
      expressionName: 'DelayValidation',
      expression: findExpression(conn.propertyExpressions, 'DelayValidation'),
      description: 'Delays connection validation until runtime.'
    },
    {
      id: 'conn:retainSameConnection',
      xmlKey: 'DTS:RetainSameConnection',
      label: 'RetainSameConnection',
      category: 'General',
      type: 'boolean',
      value: normalizeBoolString(conn.retainSameConnection, 'False'),
      defaultValue: 'False',
      supportsExpression: canExpr('RetainSameConnection'),
      ...(canExpr('RetainSameConnection') ? { expressionName: 'RetainSameConnection', expression: findExpression(conn.propertyExpressions, 'RetainSameConnection') } : {}),
      description: 'Reuses the same physical database connection across tasks (required for temp tables and explicit transactions).'
    },
    {
      id: 'conn:connectionString',
      xmlKey: 'DTS:ConnectionString',
      label: 'ConnectionString',
      category: 'Connection',
      type: 'string',
      value: conn.sanitizedConnectionString,
      defaultValue: '',
      supportsExpression: canExpr('ConnectionString'),
      ...(canExpr('ConnectionString') ? { expressionName: 'ConnectionString', expression: findExpression(conn.propertyExpressions, 'ConnectionString') } : {}),
      description: 'Sanitized non-secret connection string (sensitive passwords are stored exclusively in the write-only secret slot).'
    },
    {
      id: 'conn:password',
      xmlKey: 'Password (Write-Only)',
      label: 'Password',
      category: 'Connection',
      type: 'secret',
      value: '',
      hasSecret: conn.hasPassword,
      description: 'Write-only secret slot routed via ssisStudio.setSecret; existing passwords are never returned to the UI.'
    }
  ]

  if (conn.kind === 'oledb' || conn.kind === 'adonet' || conn.kind === 'custom') {
    descriptors.push(
      {
        id: 'conn:serverName',
        xmlKey: 'ServerName',
        label: 'ServerName',
        category: 'Connection',
        type: 'string',
        value: conn.parsedFields.server ?? '',
        defaultValue: '',
        supportsExpression: canExpr('ServerName'),
        ...(canExpr('ServerName') ? { expressionName: 'ServerName', expression: findExpression(conn.propertyExpressions, 'ServerName') } : {}),
        description: 'Database server host/instance name.'
      },
      {
        id: 'conn:initialCatalog',
        xmlKey: 'InitialCatalog',
        label: 'InitialCatalog',
        category: 'Connection',
        type: 'string',
        value: conn.parsedFields.database ?? '',
        defaultValue: '',
        supportsExpression: canExpr('InitialCatalog'),
        ...(canExpr('InitialCatalog') ? { expressionName: 'InitialCatalog', expression: findExpression(conn.propertyExpressions, 'InitialCatalog') } : {}),
        description: 'Target database name (Initial Catalog).'
      }
    )
  }

  return descriptors
}

export function applyConnectionPropertyChange(
  conn: SsisConnectionManagerView,
  descriptorId: string,
  nextValue: string | undefined
): SsisConnectionManagerView {
  if (descriptorId === 'conn:name') {
    const trimmed = (nextValue ?? '').trim()
    return trimmed ? { ...conn, name: trimmed } : conn
  }
  if (descriptorId === 'conn:description') {
    return nextValue ? { ...conn, description: nextValue } : { ...conn, description: undefined }
  }
  if (descriptorId === 'conn:delayValidation') {
    return { ...conn, delayValidation: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'conn:retainSameConnection') {
    return { ...conn, retainSameConnection: parseBoolString(nextValue ?? 'False') }
  }
  if (descriptorId === 'conn:connectionString') {
    return { ...conn, sanitizedConnectionString: nextValue ?? '' }
  }
  if (descriptorId === 'conn:serverName') {
    const val = nextValue ?? ''
    const nextCs = upsertConnStringKey(conn.sanitizedConnectionString, ['Data Source', 'Server'], val)
    return {
      ...conn,
      sanitizedConnectionString: nextCs,
      parsedFields: { ...conn.parsedFields, server: val || undefined }
    }
  }
  if (descriptorId === 'conn:initialCatalog') {
    const val = nextValue ?? ''
    const nextCs = upsertConnStringKey(conn.sanitizedConnectionString, ['Initial Catalog', 'Database'], val)
    return {
      ...conn,
      sanitizedConnectionString: nextCs,
      parsedFields: { ...conn.parsedFields, database: val || undefined }
    }
  }
  return conn
}

export function applyConnectionExpressionChange(
  conn: SsisConnectionManagerView,
  expressionName: string,
  nextExpression: string | undefined
): SsisConnectionManagerView {
  return {
    ...conn,
    propertyExpressions: upsertPropertyExpression<SsisPropertyExpressionView>(conn.propertyExpressions, expressionName, nextExpression)
  }
}

// ============================================================================
// Modified-from-Default, Reset, Filter & Sort Engine
// ============================================================================

export function hasActiveExpression(descriptor: SsisPropertyDescriptor): boolean {
  return Boolean(descriptor.expression && descriptor.expression.trim().length > 0)
}

export function isPropertyModified(descriptor: SsisPropertyDescriptor): boolean {
  if (descriptor.isCustom) return true
  if (hasActiveExpression(descriptor)) return true
  if (descriptor.readOnly || descriptor.type === 'readonly' || descriptor.type === 'secret' || descriptor.isMixed) {
    return false
  }
  if (descriptor.defaultValue === undefined) return false
  if (descriptor.type === 'boolean') {
    return normalizeBoolString(descriptor.value) !== normalizeBoolString(descriptor.defaultValue)
  }
  return descriptor.value.trim().toLowerCase() !== descriptor.defaultValue.trim().toLowerCase()
}

export function canResetProperty(descriptor: SsisPropertyDescriptor): boolean {
  if (descriptor.readOnly || descriptor.type === 'readonly' || descriptor.type === 'secret') return false
  if (descriptor.isCustom) return true
  if (descriptor.defaultValue === undefined) return false
  return isPropertyModified(descriptor) || Boolean(descriptor.isMixed)
}

export function resetPropertyValue(descriptor: SsisPropertyDescriptor): string | undefined {
  if (descriptor.isCustom) return undefined
  return descriptor.defaultValue
}

export function countPropertyBadges(descriptors: readonly SsisPropertyDescriptor[]): {
  readonly total: number
  readonly modified: number
  readonly fx: number
} {
  let modified = 0
  let fx = 0
  for (const d of descriptors) {
    if (isPropertyModified(d)) modified++
    if (hasActiveExpression(d)) fx++
  }
  return { total: descriptors.length, modified, fx }
}

export function filterPropertyDescriptors(
  descriptors: readonly SsisPropertyDescriptor[],
  options: SsisPropertyFilterOptions = {}
): readonly SsisPropertyDescriptor[] {
  const filterMode = options.filter ?? 'all'
  const query = (options.query ?? '').trim().toLowerCase()

  return descriptors.filter(d => {
    if (filterMode === 'modified' && !isPropertyModified(d)) return false
    if (filterMode === 'fx' && !hasActiveExpression(d)) return false
    if (!query) return true
    return d.label.toLowerCase().includes(query)
      || d.xmlKey.toLowerCase().includes(query)
      || d.category.toLowerCase().includes(query)
      || d.value.toLowerCase().includes(query)
      || (d.expression ? d.expression.toLowerCase().includes(query) : false)
      || d.description.toLowerCase().includes(query)
  })
}

export function groupAndSortPropertyDescriptors(
  descriptors: readonly SsisPropertyDescriptor[],
  options: SsisPropertyFilterOptions = {}
): readonly SsisPropertyGroup[] {
  const filtered = filterPropertyDescriptors(descriptors, options)
  if (filtered.length === 0) return []

  const sortMode = options.sort ?? 'categorized'
  if (sortMode === 'alphabetical') {
    const sorted = [...filtered].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }))
    return [{ category: 'All Properties', items: sorted }]
  }

  const byCategory = new Map<SsisPropertyCategory, SsisPropertyDescriptor[]>()
  for (const d of filtered) {
    const bucket = byCategory.get(d.category)
    if (bucket) bucket.push(d)
    else byCategory.set(d.category, [d])
  }

  const groups: SsisPropertyGroup[] = []
  for (const category of ssisPropertyCategoryOrder) {
    const items = byCategory.get(category)
    if (items && items.length > 0) {
      groups.push({ category, items })
      byCategory.delete(category)
    }
  }
  for (const [category, items] of byCategory) {
    if (items.length > 0) groups.push({ category, items })
  }
  return groups
}
