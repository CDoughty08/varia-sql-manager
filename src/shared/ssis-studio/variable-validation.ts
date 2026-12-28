import { ssisDesignValueRefused } from '../ssis/values.ts'

export interface SsisTypeInfo {
  readonly friendlyName: string
  readonly ssisType: string
}

export interface RowValidationIssue {
  readonly rowKey: string
  readonly rowNumber: number
  readonly label: string
  readonly field: 'name' | 'namespace' | 'value'
  readonly message: string
}

export interface VariableRowValidation {
  readonly nameError: string | null
  readonly namespaceError: string | null
  readonly valueError: string | null
}

export interface ProjectParamRowValidation {
  readonly nameError: string | null
  readonly valueError: string | null
}

export const MAX_SSIS_IDENTIFIER_CHARS = 256

const IDENTIFIER_PATTERN = /^[\p{L}_][\p{L}\p{Nd}_]*$/u

export function describeVariableDataType(code: number): SsisTypeInfo {
  switch (code) {
    case 2: return { friendlyName: 'Int16', ssisType: 'DT_I2' }
    case 3: return { friendlyName: 'Int32', ssisType: 'DT_I4' }
    case 4: return { friendlyName: 'Single', ssisType: 'DT_R4' }
    case 5: return { friendlyName: 'Double', ssisType: 'DT_R8' }
    case 6: return { friendlyName: 'Decimal', ssisType: 'DT_CY' }
    case 7: return { friendlyName: 'DateTime', ssisType: 'DT_DBTIMESTAMP' }
    case 8: return { friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
    case 11: return { friendlyName: 'Boolean', ssisType: 'DT_BOOL' }
    case 13: return { friendlyName: 'Object', ssisType: 'DT_UNKNOWN' }
    case 14: return { friendlyName: 'Decimal', ssisType: 'DT_DECIMAL(4)' }
    case 16: return { friendlyName: 'SByte', ssisType: 'DT_I1' }
    case 17: return { friendlyName: 'Byte', ssisType: 'DT_UI1' }
    case 18: return { friendlyName: 'UInt16', ssisType: 'DT_UI2' }
    case 19: return { friendlyName: 'UInt32', ssisType: 'DT_UI4' }
    case 20: return { friendlyName: 'Int64', ssisType: 'DT_I8' }
    case 21: return { friendlyName: 'UInt64', ssisType: 'DT_UI8' }
    case 72: return { friendlyName: 'Guid', ssisType: 'DT_GUID' }
    default: return { friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
  }
}

export function describeProjectParamDataType(code: number): SsisTypeInfo {
  switch (code) {
    case 3: return { friendlyName: 'Boolean', ssisType: 'DT_BOOL' }
    case 5: return { friendlyName: 'SByte', ssisType: 'DT_I1' }
    case 6: return { friendlyName: 'Byte', ssisType: 'DT_UI1' }
    case 7: return { friendlyName: 'Int16', ssisType: 'DT_I2' }
    case 8: return { friendlyName: 'UInt16', ssisType: 'DT_UI2' }
    case 9: return { friendlyName: 'Int32', ssisType: 'DT_I4' }
    case 10: return { friendlyName: 'UInt32', ssisType: 'DT_UI4' }
    case 11: return { friendlyName: 'Int64', ssisType: 'DT_I8' }
    case 12: return { friendlyName: 'UInt64', ssisType: 'DT_UI8' }
    case 13: return { friendlyName: 'Single', ssisType: 'DT_R4' }
    case 14: return { friendlyName: 'Double', ssisType: 'DT_R8' }
    case 15: return { friendlyName: 'Decimal', ssisType: 'DT_DECIMAL(4)' }
    case 16: return { friendlyName: 'DateTime', ssisType: 'DT_DBTIMESTAMP' }
    case 18:
    default: return { friendlyName: 'String', ssisType: 'DT_WSTR(4000)' }
  }
}

/**
 * Returns true when `value` (after trimming) is a valid SSIS identifier safe for `@[Namespace::Name]`
 * and `@[$Project::Name]` expressions: starts with a Unicode letter or `_`, followed only by letters,
 * decimal digits, or `_`.
 */
export function isValidSsisIdentifier(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SSIS_IDENTIFIER_CHARS) return false
  return IDENTIFIER_PATTERN.test(trimmed)
}

export function validateSsisIdentifier(value: string, label: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return `${label} is required.`
  if (trimmed.length > MAX_SSIS_IDENTIFIER_CHARS) return `${label} exceeds maximum length of ${MAX_SSIS_IDENTIFIER_CHARS} characters.`
  if (!IDENTIFIER_PATTERN.test(trimmed)) {
    return `${label} must start with a letter or '_' and contain only letters, digits, or '_'.`
  }
  return null
}

export function validateSsisNamespace(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.toLowerCase() === 'system') return 'System:: variables are read-only and cannot be modified.'
  return validateSsisIdentifier(trimmed, 'Variable namespace')
}

export function normalizeSsisBoolOption(raw: string | null | undefined): 'True' | 'False' | null {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (trimmed === '' || trimmed === 'false' || trimmed === '0') return 'False'
  if (trimmed === 'true' || trimmed === '1' || trimmed === '-1') return 'True'
  return null
}

export function validateSsisDesignValue(
  raw: string | null | undefined,
  surface: 'variable' | 'projectParam',
  dataType: number
): string | null {
  if (raw === null || raw === undefined) return null
  const info = surface === 'variable' ? describeVariableDataType(dataType) : describeProjectParamDataType(dataType)
  return ssisDesignValueRefused(info.friendlyName, raw) ? `Value is not a valid ${info.friendlyName} (${info.ssisType}).` : null
}

export interface VariableValidationInputRow {
  readonly localKey: string
  readonly scopeId: string
  readonly scopeName: string
  readonly namespace: string
  readonly name: string
  readonly dataType: number
  readonly value: string | null
  readonly sensitive: boolean
  readonly evaluateAsExpression: boolean
  readonly expression: string
}

export function validateVariableRows(rows: readonly VariableValidationInputRow[]): {
  readonly byKey: ReadonlyMap<string, VariableRowValidation>
  readonly issues: readonly RowValidationIssue[]
} {
  const byKey = new Map<string, VariableRowValidation>()
  const issues: RowValidationIssue[] = []
  const seenCounts = new Map<string, number>()

  for (const row of rows) {
    const ns = (row.namespace.trim() || 'User').toLowerCase()
    const name = row.name.trim().toLowerCase()
    if (name.length > 0) {
      const key = `${row.scopeId.toLowerCase()}\0${ns}\0${name}`
      seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1)
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const rowNumber = i + 1
    const trimmedNs = row.namespace.trim() || 'User'
    const trimmedName = row.name.trim()
    const label = trimmedName ? `${trimmedNs}::${trimmedName}` : `row ${rowNumber}`

    const namespaceError = validateSsisNamespace(trimmedNs)
    let nameError = validateSsisIdentifier(row.name, 'Variable name')
    if (!nameError && trimmedName.length > 0) {
      const dupKey = `${row.scopeId.toLowerCase()}\0${trimmedNs.toLowerCase()}\0${trimmedName.toLowerCase()}`
      if ((seenCounts.get(dupKey) ?? 0) > 1) {
        nameError = `Duplicate variable '${trimmedNs}::${trimmedName}' in scope '${row.scopeName}'.`
      }
    }

    const effectiveEvalAsExpr = row.evaluateAsExpression && row.expression.trim().length > 0
    const valueError = row.sensitive || effectiveEvalAsExpr
      ? null
      : validateSsisDesignValue(row.value, 'variable', row.dataType)

    byKey.set(row.localKey, { nameError, namespaceError, valueError })

    if (namespaceError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'namespace', message: namespaceError })
    if (nameError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'name', message: nameError })
    if (valueError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'value', message: valueError })
  }

  return { byKey, issues }
}

export interface ProjectParamValidationInputRow {
  readonly localKey: string
  readonly name: string
  readonly dataType: number
  readonly value: string | null
  readonly sensitive: boolean
}

export function validateProjectParamRows(rows: readonly ProjectParamValidationInputRow[]): {
  readonly byKey: ReadonlyMap<string, ProjectParamRowValidation>
  readonly issues: readonly RowValidationIssue[]
} {
  const byKey = new Map<string, ProjectParamRowValidation>()
  const issues: RowValidationIssue[] = []
  const seenCounts = new Map<string, number>()

  for (const row of rows) {
    const name = row.name.trim().toLowerCase()
    if (name.length > 0) {
      seenCounts.set(name, (seenCounts.get(name) ?? 0) + 1)
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const rowNumber = i + 1
    const trimmedName = row.name.trim()
    const label = trimmedName ? `$Project::${trimmedName}` : `row ${rowNumber}`

    let nameError = validateSsisIdentifier(row.name, 'Parameter name')
    if (!nameError && trimmedName.length > 0 && (seenCounts.get(trimmedName.toLowerCase()) ?? 0) > 1) {
      nameError = `Duplicate project parameter name '${trimmedName}'.`
    }

    const valueError = row.sensitive
      ? null
      : validateSsisDesignValue(row.value, 'projectParam', row.dataType)

    byKey.set(row.localKey, { nameError, valueError })

    if (nameError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'name', message: nameError })
    if (valueError) issues.push({ rowKey: row.localKey, rowNumber, label, field: 'value', message: valueError })
  }

  return { byKey, issues }
}

export function formatValidationSummary(surface: string, issues: readonly RowValidationIssue[]): string {
  const first = issues[0]
  if (!first) return ''
  if (issues.length === 1) {
    return `Cannot save ${surface}: ${first.label} — ${first.message}`
  }
  return `Cannot save ${surface} (${issues.length} issues): ${first.label} — ${first.message}`
}
