// Execute Package (SSISDB): grouping CM.* connection manager parameters, resolving effective parameter values and sources,
// validating required inputs and generating SSMS-style T-SQL scripts (with a commented SYNCHRONIZED option). Pure, erasable TS.
import { catalogDatabase, loggingLevels } from './catalog.ts'
import type { SsisEnvironmentVariablePreview, SsisExecutePackage, SsisPackageExecuteModel, SsisParameter } from './schema.ts'
import { ssisValueProblem } from './values.ts'

export interface ExecuteParameterEntry {
  readonly objectType: 20 | 30
  readonly scope: 'project' | 'package'
  readonly parameter: SsisParameter
}
export interface ConnectionManagerPropertyEntry {
  readonly objectType: 20 | 30
  readonly scope: 'project' | 'package'
  readonly managerName: string
  readonly propertyName: string
  readonly parameter: SsisParameter
}
export interface ConnectionManagerGroup {
  readonly name: string
  readonly objectType: 20 | 30
  readonly scope: 'project' | 'package'
  readonly properties: readonly ConnectionManagerPropertyEntry[]
}

/** Splits catalog.object_parameters into regular parameters and grouped CM.<Manager>.<Property> connection managers. */
export function partitionExecuteParameters(
  projectParameters: readonly SsisParameter[],
  packageParameters: readonly SsisParameter[]
): { readonly parameters: readonly ExecuteParameterEntry[]; readonly connectionManagers: readonly ConnectionManagerGroup[] } {
  const regular: ExecuteParameterEntry[] = []
  const managerMap = new Map<string, { name: string; objectType: 20 | 30; scope: 'project' | 'package'; properties: ConnectionManagerPropertyEntry[] }>()

  const visit = (objectType: 20 | 30, scope: 'project' | 'package', list: readonly SsisParameter[]) => {
    for (const parameter of list) {
      const match = /^CM\.([^.]+)\.(.+)$/.exec(parameter.name)
      if (!match) {
        regular.push({ objectType, scope, parameter })
        continue
      }
      const managerName = match[1]!, propertyName = match[2]!
      const key = `${objectType}:${managerName.toLowerCase()}`
      let group = managerMap.get(key)
      if (!group) {
        group = { name: managerName, objectType, scope, properties: [] }
        managerMap.set(key, group)
      }
      group.properties.push({ objectType, scope, managerName, propertyName, parameter })
    }
  }
  visit(20, 'project', projectParameters)
  visit(30, 'package', packageParameters)

  const connectionManagers = [...managerMap.values()].sort((a, b) => a.objectType - b.objectType || a.name.localeCompare(b.name))
  return { parameters: regular, connectionManagers }
}

export type ExecuteValueSource = 'override' | 'environment' | 'catalog' | 'default' | 'none'
export interface ResolvedParameterValue {
  readonly source: ExecuteValueSource
  readonly displayValue: string
  readonly sourceLabel: string
  readonly missingRequired: boolean
  /** The value is hidden. `displayValue` is a mask, never text to edit or run with. */
  readonly masked?: true
}

export const parameterOverrideKey = (objectType: 20 | 30, name: string): string => `${objectType}:${name.toLowerCase()}`

/** Resolves what value a parameter will run with, given the selected environment reference and runtime overrides. */
export function resolveExecuteParameter(
  parameter: SsisParameter,
  overrideValue: string | undefined,
  reference: { readonly folder?: string; readonly environment: string } | undefined,
  packageFolder: string,
  variables: readonly SsisEnvironmentVariablePreview[],
  truncated = false
): ResolvedParameterValue {
  if (overrideValue !== undefined) {
    return { source: 'override', displayValue: parameter.sensitive ? '********' : overrideValue, sourceLabel: 'Set for this run', missingRequired: false }
  }
  if (parameter.valueSet && parameter.valueType === 'R') {
    if (reference) {
      const envFolder = (reference.folder ?? packageFolder).toLowerCase()
      const envName = reference.environment.toLowerCase()
      const varName = parameter.variable?.toLowerCase()
      const found = varName === undefined
        ? undefined
        : variables.find(item => item.environmentFolder.toLowerCase() === envFolder && item.environment.toLowerCase() === envName && item.name.toLowerCase() === varName)
      if (!found) {
        if (truncated) {
          return { source: 'environment', displayValue: '', sourceLabel: parameter.variable ? `Env: ${parameter.variable}` : 'Environment variable', missingRequired: false }
        }
        return {
          source: 'none',
          displayValue: '',
          sourceLabel: parameter.variable ? `Missing "${parameter.variable}" in ${reference.environment}` : `Missing variable in ${reference.environment}`,
          missingRequired: parameter.required
        }
      }
      const masked = parameter.sensitive || found.sensitive || found.masked
      return {
        source: 'environment',
        displayValue: masked ? '********' : found.value ?? '',
        sourceLabel: parameter.variable ? `Env: ${parameter.variable}` : 'Environment variable',
        missingRequired: false,
        ...masked ? { masked } : {}
      }
    }
    if (!parameter.required) {
      // The catalog query deliberately omits sensitive defaults.
      if (!parameter.sensitive && parameter.designDefault === undefined)
        return { source: 'none', displayValue: '', sourceLabel: 'No design default (environment not chosen)', missingRequired: false }
      return {
        source: 'default', displayValue: parameter.sensitive ? '********' : parameter.designDefault ?? '',
        ...parameter.sensitive ? { masked: true } : {},
        sourceLabel: 'Design default (environment not chosen)', missingRequired: false
      }
    }
    return { source: 'none', displayValue: '', sourceLabel: parameter.variable ? `Needs environment (${parameter.variable})` : 'No environment selected', missingRequired: parameter.required }
  }
  if (parameter.valueSet && parameter.valueType === 'V') {
    return { source: 'catalog', displayValue: parameter.sensitive ? '********' : parameter.value ?? '', sourceLabel: 'Configured', missingRequired: false }
  }
  if (!parameter.required && parameter.designDefault !== undefined) {
    return { source: 'default', displayValue: parameter.sensitive ? '********' : parameter.designDefault, sourceLabel: 'Default', missingRequired: false }
  }
  return { source: 'none', displayValue: '', sourceLabel: 'No value', missingRequired: parameter.required }
}

export interface MissingParameter { readonly objectType: 20 | 30; readonly name: string }

/** Required parameters that still have no resolved value (environment unbound and no override). */
export function missingRequiredParameters(
  model: Pick<SsisPackageExecuteModel, 'folder' | 'projectParameters' | 'packageParameters' | 'references' | 'environmentVariables'> & { readonly truncated?: boolean },
  referenceId: number | undefined,
  overrides: Readonly<Record<string, string>>
): readonly MissingParameter[] {
  const reference = referenceId === undefined ? undefined : model.references.find(item => item.id === referenceId)
  const missing: MissingParameter[] = []
  const check = (objectType: 20 | 30, list: readonly SsisParameter[]) => {
    for (const parameter of list) {
      if (!parameter.required) continue
      const resolved = resolveExecuteParameter(parameter, overrides[parameterOverrideKey(objectType, parameter.name)], reference, model.folder, model.environmentVariables, model.truncated)
      if (resolved.missingRequired) missing.push({ objectType, name: parameter.name })
    }
  }
  check(20, model.projectParameters)
  check(30, model.packageParameters)
  return missing
}

/** The parameters set for this run to text their data type does not take, with what each must be. */
export function invalidParameterValues(
  model: Pick<SsisPackageExecuteModel, 'projectParameters' | 'packageParameters'>,
  overrides: Readonly<Record<string, string>>
): ReadonlyMap<string, string> {
  const invalid = new Map<string, string>()
  for (const [objectType, list] of [[20, model.projectParameters], [30, model.packageParameters]] as const) for (const { name, dataType } of list) {
    const key = parameterOverrideKey(objectType, name), problem = Object.hasOwn(overrides, key) ? ssisValueProblem(dataType, overrides[key]) : undefined
    if (problem) invalid.set(key, problem)
  }
  return invalid
}

const sqlLiteral = (text: string): string => `N'${text.replaceAll("'", "''")}'`

/** Validates SSISDB DUMP_EVENT_CODE: semicolon-separated hex (0x...) or decimal event/error codes, <= 256 chars, no NULs. */
export function isValidDumpEventCode(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 256 || trimmed.includes('\0')) return false
  return trimmed.split(';').every(part => /^(?:0[xX][0-9a-fA-F]{1,16}|[+-]?\d{1,19})$/.test(part.trim()))
}

const safeInt = (value: string): string => /^[+-]?\d+$/.test(value.trim()) ? value.trim() : sqlLiteral(value)
const safeNum = (value: string): string => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()) ? value.trim() : sqlLiteral(value)

function decimalSqlType(value: string): string {
  const trimmed = value.trim().replace(/^[+-]/, '')
  const match = /^(\d*)(?:\.(\d+))?$/.exec(trimmed)
  if (!match) return 'decimal(38, 10)'
  const frac = match[2]?.length ?? 0
  const scale = Math.min(38, frac)
  return `decimal(38, ${scale})`
}

/** Unquoted placeholder so a script with sensitive values fails to parse if run unedited (matches <password>/<secret>). */
export const sensitiveValuePlaceholder = '<sensitive value>'
/** Header prepended to Execute Package scripts that contain any sensitive parameter or property override. */
export const sensitiveScriptHeader = '/* Varia leaves sensitive values out of scripts. Replace <sensitive value> with the value before running this script. */'

/** Emits a DECLARE statement when a typed sql_variant value is needed: T-SQL EXEC cannot take CONVERT(...) inline. */
function parameterBinding(varName: string, dataType: string, value: string, sensitive?: boolean): { readonly decl?: string; readonly expr: string } {
  if (sensitive) return { expr: sensitiveValuePlaceholder }
  const lower = dataType.toLowerCase()
  if (lower === 'boolean') return { decl: `DECLARE ${varName} bit = ${/^(true|1)$/i.test(value.trim()) ? 1 : 0};`, expr: varName }
  if (lower === 'byte') return { decl: `DECLARE ${varName} tinyint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'sbyte' || lower === 'int16') return { decl: `DECLARE ${varName} smallint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'int32') return { decl: `DECLARE ${varName} int = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'int64' || lower === 'uint32' || lower === 'uint64') return { decl: `DECLARE ${varName} bigint = ${safeInt(value || '0')};`, expr: varName }
  if (lower === 'single') return { decl: `DECLARE ${varName} real = ${safeNum(value || '0')};`, expr: varName }
  if (lower === 'double') return { decl: `DECLARE ${varName} float = ${safeNum(value || '0')};`, expr: varName }
  if (lower === 'decimal') return { decl: `DECLARE ${varName} ${decimalSqlType(value || '0')} = ${safeNum(value || '0')};`, expr: varName }
  if (lower === 'datetime') return { decl: `DECLARE ${varName} datetime2 = ${sqlLiteral(value)};`, expr: varName }
  return { expr: sqlLiteral(value) }
}

/**
 * Generates SSMS-style T-SQL for Execute Package (for ScriptDrawer, Copy, Save or New Query).
 * Sensitive values are never echoed in clear text. Includes SSMS's commented SYNCHRONIZED option so users copying the script
 * can opt into synchronous waits if desired, while Varia's own Execute button always runs asynchronously.
 */
export function buildExecutePackageScript(action: SsisExecutePackage): string {
  const db = `[${catalogDatabase}]`
  const hasSensitive = action.parameters.some(param => param.sensitive) || action.propertyOverrides.some(override => override.sensitive)
  const lines: string[] = [
    ...hasSensitive ? [sensitiveScriptHeader] : [],
    'DECLARE @execution_id bigint;',
    `EXEC ${db}.[catalog].[create_execution]`,
    `    @folder_name = ${sqlLiteral(action.folder)},`,
    `    @project_name = ${sqlLiteral(action.project)},`,
    `    @package_name = ${sqlLiteral(action.package)},`,
    `    @reference_id = ${action.referenceId === undefined ? 'NULL' : String(action.referenceId)},`,
    `    @use32bitruntime = ${action.use32bit ? 1 : 0},`,
    ...action.runInScaleOut ? [
      '    @runinscaleout = 1,',
      `    @useanyworker = ${action.useAnyWorker === false ? 0 : 1},`
    ] : [],
    '    @execution_id = @execution_id OUTPUT;',
    'SELECT @execution_id AS [execution_id];'
  ]

  let varIndex = 0
  for (const param of action.parameters) {
    const binding = parameterBinding(`@var${varIndex}`, param.dataType, param.value, param.sensitive)
    if (binding.decl) {
      lines.push(binding.decl)
      varIndex++
    }
    lines.push(
      `EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = ${param.objectType}, @parameter_name = ${sqlLiteral(param.name)}, @parameter_value = ${binding.expr};`
    )
  }

  if (action.loggingLevel !== undefined) {
    const label = loggingLevels.find(item => item.code === action.loggingLevel)?.label
    lines.push(
      `DECLARE @logging_level smallint = ${action.loggingLevel};${label ? ` -- ${label}` : ''}`,
      `EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'LOGGING_LEVEL', @parameter_value = @logging_level;`
    )
    if (action.loggingLevel === 100 && action.customizedLoggingLevel) {
      lines.push(
        `EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'CUSTOMIZED_LOGGING_LEVEL', @parameter_value = ${sqlLiteral(action.customizedLoggingLevel)};`
      )
    }
  }
  if (action.dumpOnError) {
    lines.push(
      'DECLARE @dump_on_error bit = 1;',
      `EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'DUMP_ON_ERROR', @parameter_value = @dump_on_error;`
    )
  }
  if (action.dumpOnEvent) {
    lines.push(
      'DECLARE @dump_on_event bit = 1;',
      `EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'DUMP_ON_EVENT', @parameter_value = @dump_on_event;`
    )
    if (action.dumpEventCode) {
      lines.push(`EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'DUMP_EVENT_CODE', @parameter_value = ${sqlLiteral(action.dumpEventCode)};`)
    }
  }

  for (const override of action.propertyOverrides) {
    const valueSql = override.sensitive ? sensitiveValuePlaceholder : sqlLiteral(override.value)
    lines.push(
      `EXEC ${db}.[catalog].[set_execution_property_override_value] @execution_id, @property_path = ${sqlLiteral(override.path)}, @property_value = ${valueSql}, @sensitive = ${override.sensitive ? 1 : 0};`
    )
  }

  lines.push(
    '-- Optional: uncomment to wait synchronously until the package completes:',
    '-- DECLARE @synchronized smallint = 1;',
    `-- EXEC ${db}.[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'SYNCHRONIZED', @parameter_value = @synchronized;`
  )
  lines.push(
    action.runInScaleOut && action.retryCount
      ? `EXEC ${db}.[catalog].[start_execution] @execution_id, @retry_count = ${action.retryCount};`
      : `EXEC ${db}.[catalog].[start_execution] @execution_id;`
  )
  return lines.join('\n')
}
