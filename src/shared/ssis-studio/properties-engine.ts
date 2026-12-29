// Shared SSIS Studio Unified Property Schema Engine (Entity Adapters, Validation, Multi-Select, Filter & Sort).
// Pure TypeScript with zero DOM/Node dependencies.

import {
  connectionByReference,
  sanitizeSsisConnectionString,
  splitConnectionSegments,
  ssisConnectionExpressionProperties,
  type SsisConnectionKind,
  type SsisConnectionManagerView,
  type SsisPropertyExpressionView
} from './connections.ts'
import {
  ssisProtectionLevels,
  ssisTargetVersions,
  type SsisDeploymentModel,
  type SsisProtectionLevel,
  type SsisTargetServerVersion
} from './contracts.ts'
import {
  isMergeComponent,
  type SsisDataFlowColumnDetailDto,
  type SsisDataFlowComponentDto,
  type SsisDataFlowComponentKind,
  type SsisDataFlowPathDto,
  type SsisDataFlowPropertyDto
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
import { readTaskSettings, taskSettingTooLarge, writeTaskSetting } from './task-settings.ts'
import {
  ssisConstraintEvalOps,
  ssisConstraintValues,
  ssisGraphLimits,
  type SsisConstraintEvalOp,
  type SsisConstraintValue,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto,
  type SsisPropertyExpressionDto
} from './graph.ts'
import {
  MULTI_VALUE_PLACEHOLDER,
  extraExecutableDisableEventHandlersSpec,
  extractAttrLocalName,
  isForeignClarkAttrKey,
  isManifestProjectPropertyKey,
  isPrototypeUnsafeKey,
  isSensitiveDataFlowPropertyName,
  isSensitiveProjectPropertyKey,
  isSensitivePropertyKey,
  isValidXmlAttributeKey,
  managedProjectPropertyKeys,
  normalizeAttrLocal,
  readonlyUnmodelledAttrLocals,
  reservedEventHandlerAttrLocals,
  reservedExecutableAttrLocals,
  reservedPackageRootAttrLocals,
  ssisPropertyCategoryOrder,
  standardPackageAttributeSpecs,
  validateCustomAttributeKey,
  validateCustomProjectPropertyKey,
  type SsisProjectPropertiesDto,
  type SsisPropertyCategory,
  type SsisPropertyDescriptor,
  type SsisPropertyFilterOptions,
  type SsisPropertyGroup,
  type SsisPropertyOption,
  type SsisPropertyValueType
} from './properties-contracts.ts'

// ============================================================================
// Shared Strict Value Parsers, Normalizers & Prototype-Safe Record Helpers
// ============================================================================

const strictIntPattern = /^-?\d+$/
const unsafeConnFieldCharPattern = /[;="'\r\n\0]/

export function parseStrictInt(raw: string, min?: number, max?: number): number | null {
  const trimmed = raw.trim()
  if (!strictIntPattern.test(trimmed)) return null
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n)) return null
  if (min !== undefined && n < min) return null
  if (max !== undefined && n > max) return null
  return n
}

export function normalizeBooleanAttr(raw: string | boolean | undefined, fallback = 'False'): string {
  if (typeof raw === 'boolean') return raw ? 'True' : 'False'
  if (raw === undefined) return fallback
  const lower = raw.trim().toLowerCase()
  if (!lower) return fallback
  if (lower === 'true' || lower === '1' || lower === '-1') return 'True'
  if (lower === 'false' || lower === '0') return 'False'
  return fallback
}

function parseStrictBoolString(raw: string): boolean | null {
  const lower = raw.trim().toLowerCase()
  if (lower === 'true' || lower === '1' || lower === '-1') return true
  if (lower === 'false' || lower === '0') return false
  return null
}

export function parseOptionSpec(opt: string): SsisPropertyOption {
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

/** Shared enum normalizer used by both `<SsisPropertyGrid />` and `GenericPropertyGrid.tsx`. */
export function normalizeEnumAttr(raw: string, options: readonly string[]): { readonly value: string; readonly isCustom: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: '', isCustom: false }
  const lower = trimmed.toLowerCase()
  for (const opt of options) {
    const parsed = parseOptionSpec(opt)
    const labelMatch = /\(([^)]+)\)/.exec(parsed.label)?.[1]
    if (
      parsed.value.toLowerCase() === lower
      || parsed.label.toLowerCase() === lower
      || (labelMatch && labelMatch.toLowerCase() === lower)
    ) {
      return { value: parsed.value, isCustom: false }
    }
  }
  return { value: trimmed, isCustom: true }
}

function matchEnumOptionValue(raw: string | undefined, options: readonly SsisPropertyOption[]): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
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
  return null
}

function safeRecordFromEntries(entries: Iterable<readonly [string, string]>): Readonly<Record<string, string>> {
  const out = Object.create(null) as Record<string, string>
  for (const [k, v] of entries) {
    if (isPrototypeUnsafeKey(k)) continue
    out[k] = v
  }
  return Object.assign({}, out)
}

function getAttrValue(attrs: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  if (!attrs) return undefined
  if (Object.hasOwn(attrs, key)) return attrs[key]
  if (key.startsWith('{')) {
    const lower = key.toLowerCase()
    for (const [k, v] of Object.entries(attrs)) {
      if (k.toLowerCase() === lower) return v
    }
    return undefined
  }
  const local = normalizeAttrLocal(key)
  for (const [k, v] of Object.entries(attrs)) {
    if (!k.startsWith('{') && normalizeAttrLocal(k) === local) return v
  }
  return undefined
}

function setOrDeleteAttr(
  attrs: Readonly<Record<string, string>> | undefined,
  key: string,
  nextValue: string | undefined
): Readonly<Record<string, string>> {
  const isClark = key.startsWith('{')
  const matchKey = isClark ? key.toLowerCase() : normalizeAttrLocal(key)
  const entries: [string, string][] = []
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (isPrototypeUnsafeKey(k)) continue
    const same = isClark
      ? k.toLowerCase() === matchKey
      : (!k.startsWith('{') && normalizeAttrLocal(k) === matchKey)
    if (!same) entries.push([k, v])
  }
  if (nextValue !== undefined && !isPrototypeUnsafeKey(key)) {
    entries.push([key, nextValue])
  }
  return safeRecordFromEntries(entries)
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

/** Whether a property expression sets the property, whatever its own value is. */
export function hasPropertyExpression(owner: { readonly propertyExpressions?: readonly { readonly name: string; readonly expression: string }[] }, name: string): boolean {
  return Boolean(findExpression(owner.propertyExpressions, name)?.trim())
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

function applyStandardAttributeSpecValue(
  attrs: Readonly<Record<string, string>> | undefined,
  spec: StandardExecutableAttributeSpec,
  nextValue: string | undefined
): Readonly<Record<string, string>> | null {
  const canonicalDefault = canonicalDefaultOfSpec(spec)
  if (nextValue === undefined) {
    return setOrDeleteAttr(attrs, spec.key, undefined)
  }

  let normalized: string
  if (spec.type === 'boolean') {
    const parsedBool = parseStrictBoolString(nextValue)
    if (parsedBool === null) return null
    normalized = parsedBool ? 'True' : 'False'
  } else if (spec.type === 'number') {
    const parsedNum = parseStrictInt(nextValue, spec.min, spec.max)
    if (parsedNum === null) return null
    normalized = String(parsedNum)
  } else if (spec.type === 'enum' && spec.options) {
    const matched = matchEnumOptionValue(nextValue, parseOptions(spec.options)!)
    if (matched === null) return null
    normalized = matched
  } else {
    normalized = nextValue.trim()
  }

  const effective = normalized === '' || normalized.toLowerCase() === canonicalDefault.toLowerCase()
    ? undefined
    : normalized
  return setOrDeleteAttr(attrs, spec.key, effective)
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
    value = normalizeBooleanAttr(raw, defaultValue)
  } else if (spec.type === 'enum' && options) {
    value = matchEnumOptionValue(raw, options) ?? (raw?.trim() || defaultValue)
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
    if (isPrototypeUnsafeKey(key) || key.toLowerCase().startsWith('xmlns') || isSensitivePropertyKey(key)) continue
    const isForeignNs = isForeignClarkAttrKey(key)
    const local = extractAttrLocalName(key).toLowerCase()
    if (!isForeignNs && (handledLocals.has(local) || reservedLocals.has(local))) continue

    if (!isForeignNs && readonlyUnmodelledAttrLocals.has(local)) {
      out.push({
        id: `readonlyAttr:${key}`,
        xmlKey: key,
        label: extractAttrLocalName(key),
        category: 'General',
        type: 'readonly',
        value,
        readOnly: true,
        description: `Standard SSIS metadata attribute '${key}' preserved automatically.`
      })
      continue
    }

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

// ============================================================================
// Enum-Derived Option Lists (Single Source of Truth from contracts.ts / graph.ts)
// ============================================================================

const targetServerVersionLabels: Readonly<Record<SsisTargetServerVersion, string>> = {
  SQLServer2019: 'SQL Server 2019 (15.0)',
  SQLServer2022: 'SQL Server 2022 (16.0)',
  SQLServer2025: 'SQL Server 2025 (17.0)'
}

const deploymentModelLabels: Readonly<Record<SsisDeploymentModel, string>> = {
  Project: 'Project Deployment Model',
  Package: 'Package Deployment Model'
}

const constraintEvalOpLabels: Readonly<Record<SsisConstraintEvalOp, string>> = {
  Constraint: 'Constraint',
  Expression: 'Expression',
  ExpressionAndConstraint: 'Expression and Constraint',
  ExpressionOrConstraint: 'Expression or Constraint'
}

const writableProtectionLevels: readonly SsisProtectionLevel[] = ssisProtectionLevels.filter(
  level => level !== 'EncryptSensitiveWithUserKey' && level !== 'EncryptAllWithUserKey'
)

function protectionLevelOptionsFor(current: SsisProtectionLevel): readonly SsisPropertyOption[] {
  const levels = writableProtectionLevels.includes(current)
    ? writableProtectionLevels
    : [...writableProtectionLevels, current]
  return levels.map(value => ({ value, label: value }))
}

const targetServerVersionOptions: readonly SsisPropertyOption[] = ssisTargetVersions.map(value => ({ value, label: targetServerVersionLabels[value] }))
const constraintValueOptions: readonly SsisPropertyOption[] = ssisConstraintValues.map(value => ({ value, label: value }))
const constraintEvalOpOptions: readonly SsisPropertyOption[] = ssisConstraintEvalOps.map(value => ({ value, label: constraintEvalOpLabels[value] }))

const logicalAndOptions: readonly SsisPropertyOption[] = [
  { value: 'True', label: 'Logical AND (All constraints must evaluate to True)' },
  { value: 'False', label: 'Logical OR (One constraint must evaluate to True)' }
]

// ============================================================================
// 1. Project (`.dtproj`) Adapter
// ============================================================================

export function buildProjectPropertyDescriptors(project: SsisProjectPropertiesDto): readonly SsisPropertyDescriptor[] {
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
      type: 'readonly',
      value: deploymentModelLabels[project.deploymentModel] ?? project.deploymentModel,
      readOnly: true,
      description: 'SSIS project deployment model (read-only; changing deployment models requires a project conversion).'
    },
    {
      id: 'project:targetServerVersion',
      xmlKey: 'TargetServerVersion',
      label: 'TargetServerVersion',
      category: 'Build & Target',
      type: 'enum',
      value: project.targetServerVersion,
      options: targetServerVersionOptions,
      readOnly: project.locked,
      description: 'Target SQL Server Integration Services runtime version (applied across all build configurations).'
    },
    {
      id: 'project:activeConfiguration',
      xmlKey: 'Configuration/Name',
      label: 'ActiveConfiguration',
      category: 'Build & Target',
      type: 'readonly',
      value: project.activeConfiguration,
      readOnly: true,
      description: 'Active build configuration in the .dtproj file (read-only).'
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
      options: protectionLevelOptionsFor(project.protectionLevel),
      readOnly: project.locked,
      description: 'Controls how sensitive values (passwords, encrypted parameters) are protected across the project and all member files.'
    }
  ]

  // Standard read-only manifest properties (ID, FormatVersion, CreationDate, CreatorName, etc.)
  const seenManifest = new Set<string>()
  const emitManifest = (key: string, value: string) => {
    const lower = key.toLowerCase()
    if (seenManifest.has(lower)) return
    seenManifest.add(lower)
    descriptors.push({
      id: `projectManifest:${key}`,
      xmlKey: `SSIS:Property[${key}]`,
      label: key,
      category: 'General',
      type: 'readonly',
      value,
      readOnly: true,
      description: `Standard .dtproj manifest property '${key}' (read-only and preserved automatically).`
    })
  }

  for (const [key, value] of Object.entries(project.manifestProperties ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (isPrototypeUnsafeKey(key) || isSensitiveProjectPropertyKey(key) || managedProjectPropertyKeys.has(key.toLowerCase())) continue
    emitManifest(key, value)
  }

  for (const [key, value] of Object.entries(project.properties).sort(([a], [b]) => a.localeCompare(b))) {
    if (isPrototypeUnsafeKey(key) || isSensitiveProjectPropertyKey(key) || managedProjectPropertyKeys.has(key.toLowerCase())) continue
    if (isManifestProjectPropertyKey(key)) {
      emitManifest(key, value)
      continue
    }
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
  if (project.locked) return project
  if (descriptorId === 'project:description') {
    return { ...project, description: nextValue ?? '' }
  }
  if (descriptorId === 'project:targetServerVersion') {
    const matched = matchEnumOptionValue(nextValue, targetServerVersionOptions)
    if (!matched) return project
    const tsv = matched as SsisTargetServerVersion
    return {
      ...project,
      targetServerVersion: tsv,
      configurations: project.configurations.map(cfg => ({ ...cfg, targetServerVersion: tsv }))
    }
  }
  if (descriptorId === 'project:protectionLevel') {
    const matched = matchEnumOptionValue(nextValue, protectionLevelOptionsFor(project.protectionLevel))
    if (!matched) return project
    const pl = matched as SsisProtectionLevel
    return {
      ...project,
      protectionLevel: pl,
      requiresPassword: pl === 'EncryptSensitiveWithPassword' || pl === 'EncryptAllWithPassword',
      configurations: project.configurations.map(cfg => ({ ...cfg, protectionLevel: pl }))
    }
  }
  if (descriptorId.startsWith('projectProp:')) {
    const key = descriptorId.slice('projectProp:'.length)
    if (
      isPrototypeUnsafeKey(key)
      || isSensitiveProjectPropertyKey(key)
      || managedProjectPropertyKeys.has(key.toLowerCase())
      || isManifestProjectPropertyKey(key)
    ) {
      return project
    }
    const entries: [string, string][] = []
    for (const [k, v] of Object.entries(project.properties)) {
      if (k !== key) entries.push([k, v])
    }
    if (nextValue !== undefined) entries.push([key, nextValue])
    return { ...project, properties: safeRecordFromEntries(entries) }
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
    properties: safeRecordFromEntries([...Object.entries(project.properties), [key.trim(), value]])
  }
}

export function removeCustomProjectProperty(
  project: SsisProjectPropertiesDto,
  key: string
): SsisProjectPropertiesDto {
  if (isManifestProjectPropertyKey(key) || managedProjectPropertyKeys.has(key.toLowerCase()) || isSensitiveProjectPropertyKey(key)) {
    return project
  }
  return {
    ...project,
    properties: safeRecordFromEntries(Object.entries(project.properties).filter(([k]) => k !== key))
  }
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

  return [
    {
      id: 'pkg:objectName',
      xmlKey: 'DTS:ObjectName',
      label: 'Name',
      category: 'General',
      type: 'readonly',
      value: pkg.objectName,
      readOnly: true,
      description: 'Logical package name (read-only here; use Rename in Solution Explorer to rename the package and .dtsx file together).'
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
      value: normalizeBooleanAttr(pkg.delayValidation, 'False'),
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
      value: normalizeBooleanAttr(pkg.disableEventHandlers, 'False'),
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
      options: protectionLevelOptionsFor(pkg.protectionLevel),
      ...(protectionDriftWarning ? { warning: protectionDriftWarning } : {}),
      description: 'Controls how sensitive information is encrypted or stripped in this package.'
    },
    ...buildCustomAttributeDescriptors(
      pkg.attributes,
      standardPackageAttributeSpecs.map(s => s.key),
      reservedPackageRootAttrLocals
    )
  ]
}

export function applyPackagePropertyChange(
  pkg: SsisPackagePropertiesDto,
  descriptorId: string,
  nextValue: string | undefined
): SsisPackagePropertiesDto {
  if (descriptorId === 'pkg:description') {
    return nextValue ? { ...pkg, description: nextValue } : { ...pkg, description: undefined }
  }
  if (descriptorId === 'pkg:localeId') {
    if (nextValue === undefined) return { ...pkg, localeId: 1033 }
    const parsed = parseStrictInt(nextValue, 0, 0x7FFFFFFF)
    return parsed === null ? pkg : { ...pkg, localeId: parsed }
  }
  if (descriptorId === 'pkg:versionBuild') {
    if (nextValue === undefined) return { ...pkg, versionBuild: 0 }
    const parsed = parseStrictInt(nextValue, 0, 0x7FFFFFFF)
    return parsed === null ? pkg : { ...pkg, versionBuild: parsed }
  }
  if (descriptorId === 'pkg:maxConcurrentExecutables') {
    if (nextValue === undefined) return { ...pkg, maxConcurrentExecutables: -1 }
    const parsed = parseStrictInt(nextValue, -1, 1024)
    return parsed === null ? pkg : { ...pkg, maxConcurrentExecutables: parsed }
  }
  if (descriptorId === 'pkg:delayValidation') {
    if (nextValue === undefined) return { ...pkg, delayValidation: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? pkg : { ...pkg, delayValidation: parsed }
  }
  if (descriptorId === 'pkg:disableEventHandlers') {
    if (nextValue === undefined) return { ...pkg, disableEventHandlers: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? pkg : { ...pkg, disableEventHandlers: parsed }
  }
  if (descriptorId === 'pkg:protectionLevel') {
    if (nextValue === undefined) return pkg
    const matched = matchEnumOptionValue(nextValue, protectionLevelOptionsFor(pkg.protectionLevel))
    return matched ? { ...pkg, protectionLevel: matched as SsisProtectionLevel } : pkg
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = standardPackageAttributeSpecs.find(s => s.key === key)
    if (!spec) return pkg
    const nextAttrs = applyStandardAttributeSpecValue(pkg.attributes, spec, nextValue)
    return nextAttrs === null ? pkg : { ...pkg, attributes: nextAttrs }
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

// Every kind with a database behind it; 'custom' covers the ODBC and ADO managers.
const sqlTaskConnectionKinds: readonly SsisConnectionKind[] = ['oledb', 'adonet', 'excel', 'custom']

/**
 * A list of the connections by name instead of the id the package stores; plain text while the connections are not known.
 * Of the kinds a setting cannot use, only the one it already refers to is listed.
 */
function connectionValue(value: string, connections: readonly SsisConnectionManagerView[], kinds: readonly SsisConnectionKind[]): Pick<SsisPropertyDescriptor, 'type' | 'options'> {
  if (connections.length === 0) return { type: 'string' }
  const current = connectionByReference(value, connections)
  const offered = connections.filter(c => c === current || kinds.includes(c.kind))
  const label = (c: SsisConnectionManagerView) => offered.some(other => other !== c && other.name === c.name) ? `${c.name} (${c.scope === 'project' ? 'Project' : 'Package'})` : c.name
  return {
    type: 'enum',
    options: [
      { value: '', label: '(None)' },
      ...offered.map(c => ({ value: c === current ? value : (c.dtsId || c.name), label: label(c) })),
      ...(value && !current ? [{ value, label: `${value} (Unresolved)` }] : [])
    ]
  }
}

export function buildExecutablePropertyDescriptors(
  exec: SsisExecutableDto,
  connections: readonly SsisConnectionManagerView[] = []
): readonly SsisPropertyDescriptor[] {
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
      value: normalizeBooleanAttr(exec.disabled, 'False'),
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
      value: normalizeBooleanAttr(exec.delayValidation, 'False'),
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

  // Task-specific quick properties backed by lossless codecs
  if (exec.kind === 'ExecuteSql' && !exec.hasProtectedObjectData) {
    const parsed = parseExecuteSqlConfigResult(exec.objectDataXml)
    if (parsed.ok) {
      const cfg = parsed.config
      descriptors.push(
        {
          id: 'sqlTask:connection',
          xmlKey: 'SQLTask:Connection',
          label: 'Connection',
          category: 'Task Properties',
          ...connectionValue(cfg.connection, connections, sqlTaskConnectionKinds),
          value: cfg.connection,
          defaultValue: '',
          supportsExpression: true,
          expressionName: 'Connection',
          expression: findExpression(exec.propertyExpressions, 'Connection'),
          description: 'Connection manager this task runs its SQL statement on.'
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
          description: 'Command timeout in seconds (0 = infinite, max 86400).'
        },
        {
          id: 'sqlTask:bypassPrepare',
          xmlKey: 'SQLTask:BypassPrepare',
          label: 'BypassPrepare',
          category: 'Task Properties',
          type: 'boolean',
          value: normalizeBooleanAttr(cfg.bypassPrepare, 'True'),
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

  const task = readTaskSettings(exec)
  for (const { spec, value } of task?.settings ?? []) {
    const when = spec.connection?.when
    const refersToConnection = spec.connection && (!when || task?.settings.find(s => s.spec.key === when.key)?.value.toLowerCase() === when.value.toLowerCase())
    descriptors.push({
      id: `task:${spec.key}`,
      xmlKey: spec.key,
      label: spec.label,
      category: 'Task Properties',
      type: spec.type,
      value: spec.type === 'boolean' ? normalizeBooleanAttr(value, spec.defaultValue) : value,
      defaultValue: spec.defaultValue,
      ...(spec.options ? { options: [...(spec.options.includes(value) ? [] : [value]), ...spec.options].map(v => ({ value: v, label: v })) } : {}),
      ...(spec.expressionName ? { supportsExpression: true, expressionName: spec.expressionName, expression: findExpression(exec.propertyExpressions, spec.expressionName) } : {}),
      ...(spec.multiline ? { multiline: true } : {}),
      ...(spec.assignment ? { expressionEditor: true, expressionAssigns: true } : {}),
      ...(refersToConnection ? connectionValue(value, connections, spec.connection!.kinds) : {}),
      description: spec.description
    })
  }
  if (task && task.parameterAssignments.length > 0) {
    descriptors.push({
      id: 'task:parameterAssignments',
      xmlKey: 'ParameterAssignment',
      label: 'ParameterAssignments',
      category: 'Task Properties',
      type: 'readonly',
      value: task.parameterAssignments.join('; '),
      readOnly: true,
      description: 'Parameters of the child package and the variables or parameters they take their values from.'
    })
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
    if (nextValue === undefined) return { ...exec, disabled: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? exec : { ...exec, disabled: parsed }
  }
  if (descriptorId === 'exec:delayValidation') {
    if (nextValue === undefined) return { ...exec, delayValidation: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? exec : { ...exec, delayValidation: parsed }
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = allExecutableStandardSpecs.find(s => s.key === key)
    if (!spec) return exec
    const nextAttrs = applyStandardAttributeSpecValue(exec.attributes, spec, nextValue)
    return nextAttrs === null ? exec : { ...exec, attributes: nextAttrs }
  }
  if (descriptorId.startsWith('sqlTask:') && !exec.hasProtectedObjectData) {
    const parsed = parseExecuteSqlConfigResult(exec.objectDataXml)
    if (!parsed.ok) return exec
    const cfg = parsed.config
    let nextCfg = cfg
    if (descriptorId === 'sqlTask:connection') {
      nextCfg = { ...cfg, connection: nextValue ?? '' }
    } else if (descriptorId === 'sqlTask:sqlSourceType') {
      if (nextValue === undefined) nextCfg = { ...cfg, sqlSourceType: 'DirectInput' }
      else if ((sqlSourceTypes as readonly string[]).includes(nextValue)) nextCfg = { ...cfg, sqlSourceType: nextValue as SqlSourceType }
      else return exec
    } else if (descriptorId === 'sqlTask:resultSet') {
      if (nextValue === undefined) nextCfg = { ...cfg, resultSet: 'None' }
      else if ((sqlResultSetModes as readonly string[]).includes(nextValue)) nextCfg = { ...cfg, resultSet: nextValue as SqlResultSetMode }
      else return exec
    } else if (descriptorId === 'sqlTask:timeOut') {
      if (nextValue === undefined) {
        nextCfg = { ...cfg, timeOut: 0 }
      } else {
        const parsedNum = parseStrictInt(nextValue, 0, 86_400)
        if (parsedNum === null) return exec
        nextCfg = { ...cfg, timeOut: parsedNum }
      }
    } else if (descriptorId === 'sqlTask:bypassPrepare') {
      if (nextValue === undefined) {
        nextCfg = { ...cfg, bypassPrepare: true }
      } else {
        const parsedBool = parseStrictBoolString(nextValue)
        if (parsedBool === null) return exec
        nextCfg = { ...cfg, bypassPrepare: parsedBool }
      }
    } else {
      return exec
    }
    return { ...exec, objectDataXml: serializeExecuteSqlConfig(nextCfg) }
  }
  if (descriptorId.startsWith('task:')) {
    return writeTaskSetting(exec, descriptorId.slice('task:'.length), nextValue)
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

/** Why `applyExecutablePropertyChange` would not take this value, in words for the user; null when it would. */
export function executablePropertyProblem(exec: SsisExecutableDto, descriptorId: string, nextValue: string | undefined): string | null {
  return descriptorId.startsWith('task:') && taskSettingTooLarge(exec, descriptorId.slice('task:'.length), nextValue)
    ? `Too long. All settings of a task together can have ${ssisGraphLimits.maxObjectDataXmlChars.toLocaleString('en-US')} characters, so the earlier value stays.`
    : null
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
    const expressionMixed = !allSameExpr
    out.push({
      ...first,
      value: allSame ? first.value : '',
      isMixed: !allSame,
      ...(expressionMixed
        ? { expression: undefined, expressionMixed: true, warning: 'Selected items have differing property expressions.' }
        : firstExpr
          ? { expression: firstExpr }
          : { expression: undefined })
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
  // Guard against leaking the `(Multiple values)` placeholder or blank string into typed fields;
  // explicit `undefined` is the sole reset-to-default trigger.
  if (nextValue === MULTI_VALUE_PLACEHOLDER) return execs
  if (nextValue !== undefined && nextValue.trim() === '') return execs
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
      value: normalizeBooleanAttr(pc.disabled, 'False'),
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
      expressionEditor: true,
      description: 'Boolean SSIS expression evaluated when EvaluationOperation uses Expression.'
    },
    {
      id: 'pc:logicalAnd',
      xmlKey: 'DTS:LogicalAnd',
      label: 'LogicalAnd',
      category: 'Evaluation',
      type: 'enum',
      value: normalizeBooleanAttr(pc.logicalAnd, 'True'),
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
    if (nextValue === undefined) return { ...pc, disabled: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? pc : { ...pc, disabled: parsed }
  }
  if (descriptorId === 'pc:value') {
    if (nextValue === undefined) return { ...pc, value: 'Success' }
    const matched = matchEnumOptionValue(nextValue, constraintValueOptions)
    return matched ? { ...pc, value: matched as SsisConstraintValue } : pc
  }
  if (descriptorId === 'pc:evalOp') {
    if (nextValue === undefined) return { ...pc, evalOp: 'Constraint' }
    const matched = matchEnumOptionValue(nextValue, constraintEvalOpOptions)
    return matched ? { ...pc, evalOp: matched as SsisConstraintEvalOp } : pc
  }
  if (descriptorId === 'pc:expression') {
    const trimmed = nextValue?.trim() ?? ''
    return trimmed ? { ...pc, expression: nextValue } : { ...pc, expression: undefined }
  }
  if (descriptorId === 'pc:logicalAnd') {
    if (nextValue === undefined) return { ...pc, logicalAnd: true }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? pc : { ...pc, logicalAnd: parsed }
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
      value: normalizeBooleanAttr(eh.disabled, 'False'),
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
      value: normalizeBooleanAttr(eh.delayValidation ?? false, 'False'),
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
    if (nextValue === undefined) return { ...eh, disabled: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? eh : { ...eh, disabled: parsed }
  }
  if (descriptorId === 'eh:delayValidation') {
    if (nextValue === undefined) return { ...eh, delayValidation: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? eh : { ...eh, delayValidation: parsed }
  }
  if (descriptorId.startsWith('attr:')) {
    const key = descriptorId.slice('attr:'.length)
    const spec = standardExecutableAttributes.find(s => s.key === key)
    if (!spec) return eh
    const nextAttrs = applyStandardAttributeSpecValue(eh.attributes, spec, nextValue)
    return nextAttrs === null ? eh : { ...eh, attributes: nextAttrs }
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

function isSensitiveDataFlowProperty(prop: SsisDataFlowPropertyDto): boolean {
  return Boolean(prop.isSensitive) || isSensitiveDataFlowPropertyName(prop.name)
}

function inferDataFlowPropertyType(prop: SsisDataFlowPropertyDto): SsisPropertyValueType {
  if (isSensitiveDataFlowProperty(prop)) return 'secret'
  if (prop.isReadOnly) return 'readonly'
  const dt = (prop.dataType ?? '').trim().toLowerCase()
  if (dt.includes('[]')) return 'string'
  if (dt.includes('boolean') || dt === 'bool') return 'boolean'
  if (
    dt.includes('int')
    || dt.includes('double')
    || dt.includes('decimal')
    || dt.includes('single')
    || dt === 'system.byte'
    || dt === 'system.sbyte'
    || dt === 'byte'
    || dt === 'sbyte'
  ) {
    return 'number'
  }
  return 'string'
}

interface KnownComponentProperty {
  readonly name: string
  readonly dataType: 'System.String' | 'System.Int32' | 'System.Boolean'
  readonly defaultValue: string
  readonly description: string
  readonly options?: readonly SsisPropertyOption[]
  readonly multiline?: boolean
}

/**
 * Properties of the components without an editor of their own that Varia offers even when the package does not have them,
 * as for one just added from the toolbox. Any other property shows as soon as the package has it.
 */
const knownComponentProperties: Partial<Record<SsisDataFlowComponentKind, readonly KnownComponentProperty[]>> = {
  Sort: [
    { name: 'EliminateDuplicates', dataType: 'System.Boolean', defaultValue: 'false', description: 'Passes on one row for each set of sort key values.' }
  ],
  MergeJoin: [
    { name: 'JoinType', dataType: 'System.Int32', defaultValue: '2', options: [{ value: '2', label: 'Inner join' }, { value: '1', label: 'Left outer join' }, { value: '0', label: 'Full outer join' }], description: 'How rows of the left and the right input are joined.' },
    { name: 'NumKeyColumns', dataType: 'System.Int32', defaultValue: '0', description: 'Number of sorted columns the inputs are joined on, starting with sort position 1.' },
    { name: 'TreatNullsAsEqual', dataType: 'System.Boolean', defaultValue: 'true', description: 'Joins rows whose keys are both null.' }
  ],
  RowCount: [
    { name: 'VariableName', dataType: 'System.String', defaultValue: '', description: 'Variable that receives the row count, such as User::RowCount.' }
  ],
  AdoNetSource: [
    { name: 'AccessMode', dataType: 'System.Int32', defaultValue: '2', options: [{ value: '0', label: 'Table or view' }, { value: '2', label: 'SQL command' }], description: 'Whether rows come from TableOrViewName or from SqlCommand.' },
    { name: 'TableOrViewName', dataType: 'System.String', defaultValue: '', description: 'Table or view to read.' },
    { name: 'SqlCommand', dataType: 'System.String', defaultValue: '', multiline: true, description: 'Query to run.' }
  ],
  AdoNetDestination: [
    { name: 'TableOrViewName', dataType: 'System.String', defaultValue: '', description: 'Table or view to write to.' }
  ]
}

const knownPropertiesOf = (comp: SsisDataFlowComponentDto): readonly KnownComponentProperty[] => isMergeComponent(comp) ? [] : knownComponentProperties[comp.kind] ?? []

/**
 * `earlier`, a component before a known property was first set, with the default it was shown with. Saving updates the
 * properties it is given and removes none, so undoing past that point has to say what the value goes back to.
 */
export function withDefaultsSetLater(earlier: SsisDataFlowComponentDto, later: SsisDataFlowComponentDto): SsisDataFlowComponentDto {
  const has = (comp: SsisDataFlowComponentDto, name: string) => comp.properties?.some(prop => prop.name === name) ?? false
  const added = knownPropertiesOf(earlier).filter(item => has(later, item.name) && !has(earlier, item.name))
  if (added.length === 0) return earlier
  return { ...earlier, properties: [...(earlier.properties ?? []), ...added.map(({ name, dataType, defaultValue }) => ({ name, dataType, value: defaultValue }))] }
}

const columnPropertyOptions: Readonly<Record<string, readonly SsisPropertyOption[]>> = {
  AggregationType: ['Group by', 'Count', 'Count all', 'Count distinct', 'Sum', 'Average', 'Minimum', 'Maximum'].map((label, value) => ({ value: String(value), label }))
}

/** Kinds with a designed editor, where column properties are edited with their meaning rather than as a list. */
const kindsWithColumnEditors: ReadonlySet<SsisDataFlowComponentKind> = new Set<SsisDataFlowComponentKind>([
  'DerivedColumn', 'Lookup', 'ConditionalSplit', 'ScriptComponent', 'OleDbSource', 'OleDbDestination', 'FlatFileSource', 'FlatFileDestination'
])
const maxColumnPropertyRows = 500

const matchesNoOption = (options: readonly SsisPropertyOption[], value: string) => !options.some(option => option.value === value)

function dataFlowPropertyDescriptor(
  prop: SsisDataFlowPropertyDto,
  place: Pick<SsisPropertyDescriptor, 'id' | 'xmlKey' | 'label' | 'category'>,
  extra?: { readonly options?: readonly SsisPropertyOption[]; readonly defaultValue?: string; readonly description?: string; readonly multiline?: boolean }
): SsisPropertyDescriptor {
  const sensitive = isSensitiveDataFlowProperty(prop)
  const type = inferDataFlowPropertyType(prop)
  const editable = type !== 'secret' && type !== 'readonly'
  const options = editable ? extra?.options : undefined
  const value = prop.value ?? ''
  return {
    ...place,
    type: options ? 'enum' : type,
    value: sensitive ? '' : type === 'boolean' ? normalizeBooleanAttr(prop.value, 'False') : value,
    ...(editable && extra?.multiline ? { multiline: true } : {}),
    ...(options ? { options: matchesNoOption(options, value) ? [{ value, label: value }, ...options] : options } : {}),
    ...(editable && extra?.defaultValue !== undefined ? { defaultValue: type === 'boolean' ? normalizeBooleanAttr(extra.defaultValue) : extra.defaultValue } : {}),
    readOnly: Boolean(prop.isReadOnly || sensitive),
    ...(sensitive ? { hasSecret: true } : {}),
    description: prop.description || extra?.description || `Component property '${prop.name}' (${prop.dataType ?? 'System.String'}).`
  }
}

/** The property with a new value, or the same object when the value is not allowed for its type. */
function withDataFlowPropertyValue(prop: SsisDataFlowPropertyDto, nextValue: string | undefined): SsisDataFlowPropertyDto {
  if (prop.isReadOnly || isSensitiveDataFlowProperty(prop)) return prop
  const type = inferDataFlowPropertyType(prop)
  if (type === 'boolean') {
    const parsed = parseStrictBoolString(nextValue ?? '')
    return parsed === null ? prop : { ...prop, value: parsed ? 'true' : 'false' }
  }
  if (type === 'number') {
    const dt = (prop.dataType ?? '').toLowerCase()
    if (dt.includes('int') || dt.includes('byte')) {
      const parsed = parseStrictInt(nextValue ?? '')
      return parsed === null ? prop : { ...prop, value: String(parsed) }
    }
    const trimmed = (nextValue ?? '').trim()
    return /^-?\d+(?:\.\d+)?$/.test(trimmed) ? { ...prop, value: trimmed } : prop
  }
  return { ...prop, value: nextValue ?? '' }
}

/** Calls `visit` for every property of an output or of an input or output column; returns the component with what it changed. */
function mapColumnProperties(comp: SsisDataFlowComponentDto, visit: (prop: SsisDataFlowPropertyDto, owner: string, id: string) => SsisDataFlowPropertyDto): SsisDataFlowComponentDto {
  if (kindsWithColumnEditors.has(comp.kind)) return comp
  const mapSame = <T,>(items: readonly T[], map: (item: T, index: number) => T): readonly T[] => {
    const next = items.map(map)
    return next.some((item, index) => item !== items[index]) ? next : items
  }
  const properties = (items: readonly SsisDataFlowPropertyDto[] | undefined, owner: string, key: string) =>
    items && mapSame(items, prop => visit(prop, owner, `dfCol:${key}:${prop.name}`))
  const columns = (items: readonly SsisDataFlowColumnDetailDto[], key: string) => mapSame(items, (column, index) => {
    const next = properties(column.properties, column.name || column.cachedName || 'Column', `${key}.${index}`)
    return next === column.properties ? column : { ...column, properties: next }
  })
  const inputDetails = comp.inputDetails && mapSame(comp.inputDetails, (input, index) => {
    const inputColumns = columns(input.inputColumns, `in${index}`)
    return inputColumns === input.inputColumns ? input : { ...input, inputColumns }
  })
  const outputDetails = comp.outputDetails && mapSame(comp.outputDetails, (output, index) => {
    const own = properties(output.properties, output.name, `out${index}`)
    const outputColumns = columns(output.outputColumns, `out${index}`)
    return own === output.properties && outputColumns === output.outputColumns ? output : { ...output, properties: own, outputColumns }
  })
  return inputDetails === comp.inputDetails && outputDetails === comp.outputDetails ? comp : { ...comp, inputDetails, outputDetails }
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

  const known = knownPropertiesOf(comp)
  const present = comp.properties ?? []
  const missing = known.filter(item => !present.some(prop => prop.name === item.name)).map(item => ({ name: item.name, dataType: item.dataType, value: item.defaultValue }))
  for (const prop of [...present, ...missing]) {
    descriptors.push(dataFlowPropertyDescriptor(prop, {
      id: `dfProp:${prop.name}`,
      xmlKey: `property[@name="${prop.name}"]`,
      label: prop.name,
      category: 'Component Properties'
    }, known.find(item => item.name === prop.name)))
  }

  let columnRows = 0
  mapColumnProperties(comp, (prop, owner, id) => {
    if (++columnRows <= maxColumnPropertyRows) {
      descriptors.push(dataFlowPropertyDescriptor(prop, { id, xmlKey: `property[@name="${prop.name}"]`, label: `${owner}: ${prop.name}`, category: 'Input & Output Properties' }, { options: columnPropertyOptions[prop.name] }))
    }
    return prop
  })
  if (columnRows > maxColumnPropertyRows) {
    descriptors.push({
      id: 'dfColMore',
      xmlKey: 'property',
      label: 'More properties',
      category: 'Input & Output Properties',
      type: 'readonly',
      value: `${columnRows - maxColumnPropertyRows} not shown`,
      readOnly: true,
      description: 'This component has more input and output column properties than the list can show.'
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
    const known = knownPropertiesOf(comp).find(item => item.name === propName)
    if (known && !existing.some(prop => prop.name === propName)) {
      const added = withDataFlowPropertyValue({ name: known.name, dataType: known.dataType, value: known.defaultValue }, nextValue ?? known.defaultValue)
      return added.value === known.defaultValue ? comp : { ...comp, properties: [...existing, added] }
    }
    let changed = false
    const nextProps = existing.map(prop => {
      if (prop.name !== propName) return prop
      const next = withDataFlowPropertyValue(prop, nextValue ?? known?.defaultValue)
      changed ||= next !== prop
      return next
    })
    return changed ? { ...comp, properties: nextProps } : comp
  }
  if (descriptorId.startsWith('dfCol:')) {
    return mapColumnProperties(comp, (prop, _owner, id) => id === descriptorId ? withDataFlowPropertyValue(prop, nextValue) : prop)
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
// 9. Connection Manager Adapter (Quote-Aware & Sanitized)
// ============================================================================

const serverKeyAliases: readonly string[] = ['Data Source', 'Server', 'Address', 'Addr', 'Network Address']
const databaseKeyAliases: readonly string[] = ['Initial Catalog', 'Database']

function upsertConnStringKey(connectionString: string, keys: readonly string[], nextValue: string): string {
  const segments = splitConnectionSegments(connectionString).filter(seg => seg.trim().length > 0)
  const lowerKeys = new Set(keys.map(k => k.toLowerCase()))
  let replaced = false
  const out: string[] = []
  for (const seg of segments) {
    const eq = seg.indexOf('=')
    if (eq > 0) {
      const rawKey = seg.slice(0, eq).trim()
      if (lowerKeys.has(rawKey.toLowerCase())) {
        if (!replaced && nextValue.trim().length > 0) {
          out.push(`${rawKey}=${nextValue.trim()}`)
          replaced = true
        }
        continue
      }
    }
    out.push(seg)
  }
  if (!replaced && nextValue.trim().length > 0) {
    out.push(`${keys[0]!}=${nextValue.trim()}`)
  }
  return out.length > 0 ? `${out.join(';')};` : ''
}

export function buildConnectionPropertyDescriptors(
  conn: SsisConnectionManagerView
): readonly SsisPropertyDescriptor[] {
  const exprAllow = new Set((ssisConnectionExpressionProperties[conn.kind] ?? []).map(n => n.toLowerCase()))
  const canExpr = (name: string): boolean => exprAllow.has(name.toLowerCase())
  const exprProps = (name: string) => canExpr(name)
    ? { supportsExpression: true, expressionName: name, expression: findExpression(conn.propertyExpressions, name) }
    : {}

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
      ...exprProps('Description'),
      description: 'Optional description of this Connection Manager.'
    },
    {
      id: 'conn:delayValidation',
      xmlKey: 'DTS:DelayValidation',
      label: 'DelayValidation',
      category: 'General',
      type: 'boolean',
      value: normalizeBooleanAttr(conn.delayValidation, 'False'),
      defaultValue: 'False',
      ...exprProps('DelayValidation'),
      description: 'Delays connection validation until runtime.'
    },
    {
      id: 'conn:retainSameConnection',
      xmlKey: 'DTS:RetainSameConnection',
      label: 'RetainSameConnection',
      category: 'General',
      type: 'boolean',
      value: normalizeBooleanAttr(conn.retainSameConnection, 'False'),
      defaultValue: 'False',
      ...exprProps('RetainSameConnection'),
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
      ...exprProps('ConnectionString'),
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
        ...exprProps('ServerName'),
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
        ...exprProps('InitialCatalog'),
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
    if (nextValue === undefined) return { ...conn, delayValidation: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? conn : { ...conn, delayValidation: parsed }
  }
  if (descriptorId === 'conn:retainSameConnection') {
    if (nextValue === undefined) return { ...conn, retainSameConnection: false }
    const parsed = parseStrictBoolString(nextValue)
    return parsed === null ? conn : { ...conn, retainSameConnection: parsed }
  }
  if (descriptorId === 'conn:connectionString') {
    const raw = nextValue ?? ''
    const { sanitized, hadSensitive } = sanitizeSsisConnectionString(raw)
    if (hadSensitive) return conn
    return { ...conn, sanitizedConnectionString: sanitized }
  }
  if (descriptorId === 'conn:serverName') {
    const val = nextValue ?? ''
    if (unsafeConnFieldCharPattern.test(val)) return conn
    const nextCs = upsertConnStringKey(conn.sanitizedConnectionString, serverKeyAliases, val)
    const { sanitized, hadSensitive } = sanitizeSsisConnectionString(nextCs)
    if (hadSensitive) return conn
    return {
      ...conn,
      sanitizedConnectionString: sanitized,
      parsedFields: { ...conn.parsedFields, server: val.trim() || undefined }
    }
  }
  if (descriptorId === 'conn:initialCatalog') {
    const val = nextValue ?? ''
    if (unsafeConnFieldCharPattern.test(val)) return conn
    const nextCs = upsertConnStringKey(conn.sanitizedConnectionString, databaseKeyAliases, val)
    const { sanitized, hadSensitive } = sanitizeSsisConnectionString(nextCs)
    if (hadSensitive) return conn
    return {
      ...conn,
      sanitizedConnectionString: sanitized,
      parsedFields: { ...conn.parsedFields, database: val.trim() || undefined }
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
    return normalizeBooleanAttr(descriptor.value) !== normalizeBooleanAttr(descriptor.defaultValue)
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
  if (descriptor.readOnly || descriptor.type === 'readonly' || descriptor.type === 'secret') return descriptor.value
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
      || (d.options?.find(o => o.value === d.value)?.label.toLowerCase().includes(query) ?? false)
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
