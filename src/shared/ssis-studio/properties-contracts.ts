// Shared SSIS Studio Properties RPC DTOs, Key Validators, Strict Zod Schemas & Descriptor Types.
// Pure TypeScript with zero DOM/Node dependencies.

import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import {
  ssisDeploymentModels,
  ssisProtectionLevels,
  ssisStudioLimits,
  ssisTargetVersions,
  type SsisDeploymentModel,
  type SsisProtectionLevel,
  type SsisTargetServerVersion
} from './contracts.ts'
import {
  standardExecutableAttributes,
  type StandardExecutableAttributeSpec
} from './editor-codecs.ts'
import {
  ssisGraphLimits,
  ssisPackagePropertiesSchema,
  type SsisPackagePropertiesDto
} from './graph.ts'
import { ssisFileSha256Schema } from './package-files.ts'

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
  /** Non-sensitive custom `<SSIS:Properties>` key/value pairs (excludes managed, manifest, and sensitive keys). */
  readonly properties: Readonly<Record<string, string>>
  /** Read-only standard `<SSIS:Properties>` manifest metadata (ID, FormatVersion, CreationDate, CreatorName, etc.). */
  readonly manifestProperties?: Readonly<Record<string, string>>
}

export interface SsisSaveProjectPropertiesInput {
  readonly projectId: string
  readonly description?: string
  readonly deploymentModel?: SsisDeploymentModel
  readonly targetServerVersion?: SsisTargetServerVersion
  readonly activeConfiguration?: string
  readonly protectionLevel?: SsisProtectionLevel
  /** Required to be true whenever `protectionLevel` or `password` changes so all member files stay consistent. */
  readonly cascadeProtectionLevel?: boolean
  /** Optional write-only password when enabling or rotating password-encrypted modes; never echoed back. */
  readonly password?: string
  /** When true alongside `password`, persists the password in the OS-backed SSIS Vault after save succeeds. */
  readonly rememberInVault?: boolean
  /** Explicitly include passwords from this project's write-only connection slots in the encrypted files. */
  readonly includeSessionPasswords?: boolean
  readonly properties?: Readonly<Record<string, string>>
  readonly requestId?: string
}

export interface SsisSaveProjectPropertiesResult {
  readonly properties: SsisProjectPropertiesDto
  readonly cascadedPackages: number
  readonly cascadedConnections: number
  readonly cascadedProjectParams: boolean
  readonly passwordChanged?: boolean
  readonly protectionChanged?: boolean
  readonly savedToVault?: boolean
  /** True when a previously vaulted password entry was removed because the password rotated without `rememberInVault` or protection moved off password mode. */
  readonly staleVaultCleared?: boolean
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
  readonly fileSha256?: string
}

export interface SsisSavePackagePropertiesInput {
  readonly packageId: string
  readonly packageProperties: SsisPackagePropertiesDto
  readonly cleanGitMode?: boolean
  readonly baseSha256?: string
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
  readonly fileSha256?: string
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
      readonly includeSessionPasswords?: boolean
      readonly confirmedPasswordRemoval?: string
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
      readonly baseSha256?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: SsisSavePackagePropertiesResult
  }
}

// ============================================================================
// Sensitive Key / Manifest Key / XML Attribute Name Guards (mirrored in C#)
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

const prototypeUnsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])

export const managedProjectPropertyKeys: ReadonlySet<string> = new Set([
  'name',
  'protectionlevel',
  'description',
  'targetserverversion'
])

export const manifestProjectPropertyKeys: ReadonlySet<string> = new Set([
  'id',
  'formatversion',
  'versionmajor',
  'versionminor',
  'versionbuild',
  'versioncomments',
  'creationdate',
  'creatorname',
  'creatorcomputername',
  'localeid'
])

export const reservedExecutableAttrLocals: ReadonlySet<string> = new Set([
  'refid',
  'creationname',
  'description',
  'dtsid',
  'executabletype',
  'objectname',
  'disabled',
  'delayvalidation'
])

export const reservedEventHandlerAttrLocals: ReadonlySet<string> = new Set([
  'refid',
  'creationname',
  'dtsid',
  'eventid',
  'eventname',
  'disabled',
  'delayvalidation'
])

export const reservedPackageRootAttrLocals: ReadonlySet<string> = new Set([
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

/** Unmodelled standard SSDT attributes preserved read-only so Reset never deletes them. */
export const readonlyUnmodelledAttrLocals: ReadonlySet<string> = new Set([
  'lastmodifiedproductversion',
  'packageformatversion',
  'taskcontact',
  'threadhint',
  'localeid',
  'versionmajor',
  'versionminor'
])

export const extraExecutableDisableEventHandlersSpec: StandardExecutableAttributeSpec = {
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

export const standardPackageAttributeSpecs: readonly StandardExecutableAttributeSpec[] = [
  ...standardExecutableAttributes,
  ...standardPackageExtraAttributes
]

const ncNamePattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const xmlAttrNamePattern = /^(?:DTS:)?[A-Za-z_][A-Za-z0-9_.-]*$/
const clarkXmlAttrPattern = /^\{([^{}\s]+)\}([A-Za-z_][A-Za-z0-9_.-]*)$/
const xmlnsUri = 'http://www.w3.org/2000/xmlns/'
const dtsNamespaceUri = 'www.microsoft.com/sqlserver/dts'
const sensitiveDfNamePattern = /(?:^|[^a-z])(?:pwd|password|secret|passphrase|apikey|api_key|accesstoken|clientsecret|privatekey)(?:$|[^a-z])/i

export function isForeignClarkAttrKey(key: string): boolean {
  const clark = clarkXmlAttrPattern.exec(key.trim())
  return Boolean(clark && clark[1]!.toLowerCase() !== dtsNamespaceUri)
}

export function extractAttrLocalName(key: string): string {
  const trimmed = key.trim()
  const clark = clarkXmlAttrPattern.exec(trimmed)
  if (clark) return clark[2]!
  const colonIdx = trimmed.indexOf(':')
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed
}

export function normalizeAttrLocal(key: string): string {
  return extractAttrLocalName(key).toLowerCase()
}

export function isPrototypeUnsafeKey(key: string): boolean {
  return prototypeUnsafeKeys.has(key.trim())
}

export function isSensitivePropertyKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  return sensitiveAttrLocals.has(extractAttrLocalName(trimmed).toLowerCase())
}

export function isSensitiveProjectPropertyKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  return sensitiveAttrLocals.has(lower) || lower.includes('password') || lower.includes('secret')
}

export function isManifestProjectPropertyKey(key: string): boolean {
  return manifestProjectPropertyKeys.has(key.trim().toLowerCase())
}

export function isSensitiveDataFlowPropertyName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return isSensitivePropertyKey(trimmed) || isSensitiveProjectPropertyKey(trimmed) || sensitiveDfNamePattern.test(trimmed)
}

export function isReservedExecutableAttrKey(key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return true
  if (trimmed.toLowerCase().startsWith('xmlns')) return true
  const clark = clarkXmlAttrPattern.exec(trimmed)
  if (clark) {
    const uri = clark[1]!.toLowerCase()
    if (uri === xmlnsUri) return true
    if (uri === dtsNamespaceUri) return reservedExecutableAttrLocals.has(clark[2]!.toLowerCase())
    return false
  }
  const colonIdx = trimmed.indexOf(':')
  const prefix = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : ''
  const local = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed
  if (prefix && prefix !== 'DTS') return false
  return reservedExecutableAttrLocals.has(local.toLowerCase())
}

/** Validates `NCName`, `DTS:NCName`, or `{namespaceUri}NCName` attribute names while rejecting xmlns, sensitive, and prototype-unsafe names. */
export function isValidXmlAttributeKey(key: string, reservedLocals?: ReadonlySet<string>): boolean {
  const trimmed = key.trim()
  if (!trimmed || trimmed.length > ssisGraphLimits.maxAttributeKeyChars || trimmed.includes('\0')) return false
  if (isPrototypeUnsafeKey(trimmed)) return false
  if (trimmed.toLowerCase().startsWith('xmlns')) return false

  let local: string
  let isForeignNamespace = false
  const clark = clarkXmlAttrPattern.exec(trimmed)
  if (clark) {
    const uri = clark[1]!
    local = clark[2]!
    if (uri.toLowerCase() === xmlnsUri || !ncNamePattern.test(local)) return false
    isForeignNamespace = uri.toLowerCase() !== dtsNamespaceUri
  } else if (xmlAttrNamePattern.test(trimmed)) {
    local = extractAttrLocalName(trimmed)
  } else {
    return false
  }

  if (local.toLowerCase() === 'xmlns') return false
  if (isSensitivePropertyKey(local)) return false
  if (!isForeignNamespace && reservedLocals && reservedLocals.has(local.toLowerCase())) return false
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
  if (isPrototypeUnsafeKey(trimmed)) return `'${trimmed}' is not a permitted attribute name.`
  if (trimmed.toLowerCase().startsWith('xmlns')) return 'Namespace declarations cannot be added as custom attributes.'

  const clark = clarkXmlAttrPattern.exec(trimmed)
  let isForeignClark = false
  if (clark) {
    const uri = clark[1]!.toLowerCase()
    if (uri === xmlnsUri) return 'Namespace declarations cannot be added as custom attributes.'
    isForeignClark = uri !== dtsNamespaceUri
  } else if (!xmlAttrNamePattern.test(trimmed)) {
    return `'${trimmed}' is not a valid XML attribute name (use letters, digits, _, ., -, optional DTS: prefix, or {namespace}name).`
  }

  const local = extractAttrLocalName(trimmed).toLowerCase()
  if (local === 'xmlns') return 'Namespace declarations cannot be added as custom attributes.'
  if (isSensitivePropertyKey(local)) {
    return `'${trimmed}' is a sensitive attribute and cannot be edited here.`
  }

  if (!isForeignClark) {
    const reserved = targetKind === 'package'
      ? reservedPackageRootAttrLocals
      : targetKind === 'eventHandler'
        ? reservedEventHandlerAttrLocals
        : reservedExecutableAttrLocals
    if (reserved.has(local)) {
      return `'${trimmed}' is a reserved SSIS attribute and is already managed as a standard property.`
    }
    const managedSpecs = targetKind === 'package'
      ? standardPackageAttributeSpecs
      : targetKind === 'executable'
        ? [...standardExecutableAttributes, extraExecutableDisableEventHandlersSpec]
        : standardExecutableAttributes
    if (local === 'isolationlevel' || managedSpecs.some(spec => normalizeAttrLocal(spec.key) === local)) {
      return `'${trimmed}' is already managed as a standard property.`
    }
  }

  if (existingAttributes) {
    const duplicate = Object.keys(existingAttributes).find(existingKey =>
      isForeignClark
        ? existingKey.toLowerCase() === trimmed.toLowerCase()
        : (!isForeignClarkAttrKey(existingKey) && normalizeAttrLocal(existingKey) === local)
    )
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
  if (isPrototypeUnsafeKey(trimmed)) return `'${trimmed}' is not a permitted property name.`
  if (isSensitiveProjectPropertyKey(trimmed)) {
    return `'${trimmed}' is a sensitive property and cannot be edited here.`
  }
  if (managedProjectPropertyKeys.has(trimmed.toLowerCase()) || isManifestProjectPropertyKey(trimmed)) {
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
    .refine(k => !isPrototypeUnsafeKey(k), 'Property key is not permitted.')
    .refine(k => !isSensitiveProjectPropertyKey(k), 'Sensitive project properties cannot be edited through saveProjectProperties.')
    .refine(k => !isManifestProjectPropertyKey(k), 'Standard manifest properties are read-only.'),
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
  includeSessionPasswords: z.boolean().optional(),
  properties: projectPropertyRecordSchema.optional(),
  requestId: opaqueId.optional()
}).strict()
  .refine(
    input => !input.includeSessionPasswords || (input.cascadeProtectionLevel === true && Boolean(input.password)
      && (input.protectionLevel === 'EncryptSensitiveWithPassword' || input.protectionLevel === 'EncryptAllWithPassword')),
    'Saving session passwords requires switching to password encryption.'
  )
  .refine(
    input => !(input.rememberInVault === true && (!input.password || input.password.length === 0)),
    'rememberInVault requires a non-empty password.'
  )
  .refine(
    input => !(input.cascadeProtectionLevel === true && input.protectionLevel === undefined && (!input.password || input.password.length === 0)),
    'cascadeProtectionLevel requires protectionLevel or password.'
  )
  .refine(
    input => !(input.password && input.password.length > 0 && input.cascadeProtectionLevel !== true),
    'Setting or rotating a project password requires cascadeProtectionLevel: true.'
  )

export const ssisGetPackagePropertiesSchema = z.object({
  packageId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisSavePackagePropertiesSchema = z.object({
  packageId: opaqueId,
  packageProperties: ssisPackagePropertiesSchema,
  cleanGitMode: z.boolean().optional(),
  baseSha256: ssisFileSha256Schema.optional(),
  requestId: opaqueId.optional()
}).strict()

// ============================================================================
// Unified Declarative Property Descriptor & Filter Types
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
  | 'Task Properties'
  | 'Component Properties'
  | 'Input & Output Properties'
  | 'Custom Attributes'
  | 'Custom Project Properties'

export const ssisPropertyCategoryOrder: readonly SsisPropertyCategory[] = [
  'General',
  'Task Properties',
  'Component Properties',
  'Input & Output Properties',
  'Build & Target',
  'Execution',
  'Evaluation',
  'Transactions',
  'Security',
  'Connection',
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
  /** True for value properties (such as a precedence constraint's Expression) that open the Expression Editor directly without a `<DTS:PropertyExpression>` override. */
  readonly expressionEditor?: boolean
  /** True when the value is text of several lines, such as a mail message. */
  readonly multiline?: boolean
  /** True when the value may assign a variable (`@[User::X] = ...`), as an Expression Task's does. */
  readonly expressionAssigns?: boolean
  readonly expressionName?: string
  readonly expression?: string
  readonly isMixed?: boolean
  /** True in multi-select mode when selected items have differing property expressions for this property. */
  readonly expressionMixed?: boolean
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
