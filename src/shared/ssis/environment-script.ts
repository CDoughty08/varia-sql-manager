// T-SQL script generation for SSISDB folder, environment, environment variable, clone, and parameter binding actions.
// Pure, erasable TypeScript: sensitive values are NEVER echoed into scripts (unquoted <sensitive value> placeholder + header).
import { catalogDatabase } from './catalog.ts'
import { sensitiveScriptHeader, sensitiveValuePlaceholder } from './execute-script.ts'
import type {
  SsisAction,
  SsisClearObjectParameterValue,
  SsisCloneEnvironment,
  SsisCreateEnvironment,
  SsisCreateEnvironmentVariable,
  SsisCreateFolder,
  SsisDeleteEnvironment,
  SsisDeleteEnvironmentVariable,
  SsisSetEnvironmentVariableProperty,
  SsisSetEnvironmentVariableProtection,
  SsisSetEnvironmentVariableValue,
  SsisSetObjectParameterValue
} from './schema.ts'

const db = `[${catalogDatabase}]`
const sqlLiteral = (text: string): string => `N'${text.replaceAll("'", "''")}'`
const sqlNullable = (text: string | undefined): string => text === undefined ? 'NULL' : sqlLiteral(text)
const safeInt = (value: string): string => /^[+-]?\d+$/.test(value.trim()) ? value.trim() : sqlLiteral(value)

/** Normalizes decimal/float strings the way C# ConvertVariant parses them (trims whitespace, strips thousands commas). */
function normalizeNumeric(value: string, allowExponent: boolean): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parts = trimmed.split(',')
  if (parts.length > 1) {
    if (!/^[+-]?\d{1,3}$/.test(parts[0]!)) return undefined
    for (let i = 1; i < parts.length - 1; i++) {
      if (!/^\d{3}$/.test(parts[i]!)) return undefined
    }
    const tail = parts[parts.length - 1]!
    const tailOk = allowExponent ? /^\d{3}(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(tail) : /^\d{3}(?:\.\d*)?$/.test(tail)
    if (!tailOk) return undefined
    return parts.join('')
  }
  const plain = allowExponent
    ? /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
    : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
  return plain.test(trimmed) ? trimmed : undefined
}

const safeNum = (value: string, allowExponent = true): string => normalizeNumeric(value, allowExponent) ?? sqlLiteral(value)

function decimalSqlType(value: string): string {
  const normalized = normalizeNumeric(value, false)
  if (!normalized) return 'decimal(38, 10)'
  const unsigned = normalized.replace(/^[+-]/, '')
  const match = /^(\d*)(?:\.(\d*))?$/.exec(unsigned)
  if (!match) return 'decimal(38, 10)'
  const frac = match[2]?.length ?? 0
  return `decimal(38, ${Math.min(38, frac)})`
}

function typedVariantBinding(varName: string, dataType: string, value: string, sensitive?: boolean): { readonly decl?: string; readonly expr: string } {
  if (sensitive) return { expr: sensitiveValuePlaceholder }
  const lower = dataType.toLowerCase()
  if (lower === 'boolean') return { decl: `DECLARE ${varName} bit = ${/^(true|1|-1)$/i.test(value.trim()) ? 1 : 0};`, expr: varName }
  if (lower === 'byte') return { decl: `DECLARE ${varName} tinyint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'sbyte' || lower === 'int16') return { decl: `DECLARE ${varName} smallint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'int32') return { decl: `DECLARE ${varName} int = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'int64' || lower === 'uint32' || lower === 'uint64') return { decl: `DECLARE ${varName} bigint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'single') return { decl: `DECLARE ${varName} real = ${safeNum(value || '0', true)};`, expr: varName }
  if (lower === 'double') return { decl: `DECLARE ${varName} float = ${safeNum(value || '0', true)};`, expr: varName }
  if (lower === 'decimal') return { decl: `DECLARE ${varName} ${decimalSqlType(value || '0')} = ${safeNum(value || '0', false)};`, expr: varName }
  if (lower === 'datetime') return { decl: `DECLARE ${varName} datetime2(7) = ${sqlLiteral(value)};`, expr: varName }
  return { expr: sqlLiteral(value) }
}

export function buildCreateFolderScript(action: SsisCreateFolder): string {
  return [
    'DECLARE @folder_id bigint;',
    `EXEC ${db}.[catalog].[create_folder] @folder_name = ${sqlLiteral(action.folder)}, @folder_id = @folder_id OUTPUT;`
  ].join('\n')
}

export function buildCreateEnvironmentScript(action: SsisCreateEnvironment): string {
  return `EXEC ${db}.[catalog].[create_environment] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @environment_description = ${sqlNullable(action.description)};`
}

export function buildDeleteEnvironmentScript(action: SsisDeleteEnvironment): string {
  return `EXEC ${db}.[catalog].[delete_environment] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)};`
}

export function buildCreateEnvironmentVariableScript(action: SsisCreateEnvironmentVariable): string {
  const binding = typedVariantBinding('@var_value', action.dataType, action.value, action.sensitive)
  const lines = [
    ...action.sensitive ? [sensitiveScriptHeader] : [],
    ...binding.decl ? [binding.decl] : [],
    `EXEC ${db}.[catalog].[create_environment_variable] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @variable_name = ${sqlLiteral(action.variableName)}, @data_type = ${sqlLiteral(action.dataType)}, @sensitive = ${action.sensitive ? 1 : 0}, @value = ${binding.expr}, @description = ${sqlNullable(action.description)};`
  ]
  return lines.join('\n')
}

export function buildSetEnvironmentVariableValueScript(action: SsisSetEnvironmentVariableValue): string {
  const binding = typedVariantBinding('@var_value', action.dataType, action.value, action.sensitive)
  const lines = [
    ...action.sensitive ? [sensitiveScriptHeader] : [],
    ...binding.decl ? [binding.decl] : [],
    `EXEC ${db}.[catalog].[set_environment_variable_value] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @variable_name = ${sqlLiteral(action.variableName)}, @value = ${binding.expr};`
  ]
  return lines.join('\n')
}

export function buildSetEnvironmentVariablePropertyScript(action: SsisSetEnvironmentVariableProperty): string {
  return `EXEC ${db}.[catalog].[set_environment_variable_property] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @variable_name = ${sqlLiteral(action.variableName)}, @property_name = ${sqlLiteral(action.propertyName)}, @property_value = ${sqlLiteral(action.propertyValue)};`
}

export function buildSetEnvironmentVariableProtectionScript(action: SsisSetEnvironmentVariableProtection): string {
  return `EXEC ${db}.[catalog].[set_environment_variable_protection] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @variable_name = ${sqlLiteral(action.variableName)}, @sensitive = ${action.sensitive ? 1 : 0};`
}

export function buildDeleteEnvironmentVariableScript(action: SsisDeleteEnvironmentVariable): string {
  return `EXEC ${db}.[catalog].[delete_environment_variable] @folder_name = ${sqlLiteral(action.folder)}, @environment_name = ${sqlLiteral(action.environment)}, @variable_name = ${sqlLiteral(action.variableName)};`
}

/** Sanitizes a sysname for safe inclusion inside a single-line `--` T-SQL comment (never allows newline or block-comment breakout). */
const sanitizeSqlCommentToken = (name: string): string =>
  name.replace(/[\r\n\u2028\u2029]+/g, ' ').replaceAll('*/', '* /')

export function buildCloneEnvironmentScript(action: SsisCloneEnvironment, skippedSensitiveNames: readonly string[] = []): string {
  const hasSensitive = action.variables.some(item => item.sensitive)
  const sanitizedSkipped = skippedSensitiveNames.map(sanitizeSqlCommentToken)
  const lines: string[] = [
    ...hasSensitive ? [sensitiveScriptHeader] : [],
    ...sanitizedSkipped.length > 0
      ? [`-- Note: ${sanitizedSkipped.length} sensitive variable${sanitizedSkipped.length === 1 ? '' : 's'} skipped (SSISDB never returns sensitive variable values): ${sanitizedSkipped.join(', ')}`]
      : [],
    `EXEC ${db}.[catalog].[create_environment] @folder_name = ${sqlLiteral(action.targetFolder)}, @environment_name = ${sqlLiteral(action.targetEnvironment)}, @environment_description = ${sqlNullable(action.description)};`
  ]
  let idx = 0
  for (const variable of action.variables) {
    const binding = typedVariantBinding(`@var${idx}`, variable.dataType, variable.value, variable.sensitive)
    if (binding.decl) {
      lines.push(binding.decl)
      idx++
    }
    lines.push(
      `EXEC ${db}.[catalog].[create_environment_variable] @folder_name = ${sqlLiteral(action.targetFolder)}, @environment_name = ${sqlLiteral(action.targetEnvironment)}, @variable_name = ${sqlLiteral(variable.name)}, @data_type = ${sqlLiteral(variable.dataType)}, @sensitive = ${variable.sensitive ? 1 : 0}, @value = ${binding.expr}, @description = ${sqlNullable(variable.description)};`
    )
  }
  return lines.join('\n')
}

export function buildSetObjectParameterValueScript(action: SsisSetObjectParameterValue): string {
  const isSensitiveLiteral = action.valueType === 'V' && !!action.sensitive
  const binding = action.valueType === 'R'
    ? { expr: sqlLiteral(action.value) }
    : typedVariantBinding('@param_value', action.dataType, action.value, isSensitiveLiteral)
  const lines = [
    ...isSensitiveLiteral ? [sensitiveScriptHeader] : [],
    ...binding.decl ? [binding.decl] : [],
    `EXEC ${db}.[catalog].[set_object_parameter_value] @object_type = ${action.objectType}, @folder_name = ${sqlLiteral(action.folder)}, @project_name = ${sqlLiteral(action.project)}, @parameter_name = ${sqlLiteral(action.parameterName)}, @parameter_value = ${binding.expr}, @object_name = ${action.objectType === 30 ? sqlNullable(action.package) : 'NULL'}, @value_type = '${action.valueType}';`
  ]
  return lines.join('\n')
}

export function buildClearObjectParameterValueScript(action: SsisClearObjectParameterValue): string {
  return `EXEC ${db}.[catalog].[clear_object_parameter_value] @object_type = ${action.objectType}, @folder_name = ${sqlLiteral(action.folder)}, @project_name = ${sqlLiteral(action.project)}, @parameter_name = ${sqlLiteral(action.parameterName)}, @object_name = ${action.objectType === 30 ? sqlNullable(action.package) : 'NULL'};`
}

export function buildSsisCatalogActionScript(action: SsisAction, skippedSensitiveNames: readonly string[] = []): string {
  switch (action.verb) {
    case 'createFolder': return buildCreateFolderScript(action)
    case 'createEnvironment': return buildCreateEnvironmentScript(action)
    case 'deleteEnvironment': return buildDeleteEnvironmentScript(action)
    case 'createEnvironmentVariable': return buildCreateEnvironmentVariableScript(action)
    case 'setEnvironmentVariableValue': return buildSetEnvironmentVariableValueScript(action)
    case 'setEnvironmentVariableProperty': return buildSetEnvironmentVariablePropertyScript(action)
    case 'setEnvironmentVariableProtection': return buildSetEnvironmentVariableProtectionScript(action)
    case 'deleteEnvironmentVariable': return buildDeleteEnvironmentVariableScript(action)
    case 'cloneEnvironment': return buildCloneEnvironmentScript(action, skippedSensitiveNames)
    case 'setObjectParameterValue': return buildSetObjectParameterValueScript(action)
    case 'clearObjectParameterValue': return buildClearObjectParameterValueScript(action)
    default: return ''
  }
}
