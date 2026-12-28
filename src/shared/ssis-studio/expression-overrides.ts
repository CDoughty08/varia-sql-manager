// The values an expression is evaluated with where they are not the saved package's own.
import type { SsisExpressionVariableRef } from './expression-hook.ts'
import { ssisExpressionLimits, type SsisExpressionOverrideInput } from './expressions.ts'

export type SsisExpressionOverrides = Readonly<Record<string, SsisExpressionOverrideInput>>

export function formatVariableToken(scope: string, name: string): string {
  return scope === 'Column' ? `[${name}]` : `@[${scope}::${name}]`
}

/** One key for every spelling of a variable: `@[User::X]`, `@[user::x]` and `@X`. */
function overrideKey(token: string): string {
  const text = token.trim().toLowerCase()
  if (!text.startsWith('@')) return text
  const name = text.replace(/^@\[?/, '').replace(/\]$/, '').trim()
  return name.includes('::') ? name : `user::${name}`
}

function isVariableReferencedInExpression(exprLower: string, scope: string, name: string): boolean {
  if (!exprLower) return false
  const nameLower = name.toLowerCase()
  if (exprLower.includes(formatVariableToken(scope, name).toLowerCase())) return true
  if (scope === 'Column') {
    if (/^[a-z_][a-z0-9_]*$/i.test(name)) {
      return new RegExp(`(?<![a-z0-9_])${nameLower}(?![a-z0-9_])`).test(exprLower)
    }
    return false
  }
  return exprLower.includes(`@[${nameLower}]`) || exprLower.includes(`@${nameLower}`)
}

function normalizeSsisOverrideType(rawType: string | undefined): string | undefined {
  const trimmed = (rawType ?? '').trim()
  if (!trimmed) return undefined
  if (/^DT_/i.test(trimmed)) return trimmed.replace(/\(.*\)$/, '').toUpperCase()
  const base = trimmed.replace(/\(.*\)$/, '').trim().toLowerCase()
  switch (base) {
    case 'wstr': return 'DT_WSTR'
    case 'str': return 'DT_STR'
    case 'i1': return 'DT_I1'
    case 'i2': return 'DT_I2'
    case 'i4': case 'int32': return 'DT_I4'
    case 'i8': case 'int64': return 'DT_I8'
    case 'ui1': case 'byte': return 'DT_UI1'
    case 'ui2': return 'DT_UI2'
    case 'ui4': return 'DT_UI4'
    case 'ui8': return 'DT_UI8'
    case 'bool': case 'boolean': return 'DT_BOOL'
    case 'r4': case 'single': return 'DT_R4'
    case 'r8': case 'double': return 'DT_R8'
    case 'numeric': return 'DT_NUMERIC'
    case 'decimal': return 'DT_DECIMAL'
    case 'cy': return 'DT_CY'
    case 'guid': return 'DT_GUID'
    case 'bytes': return 'DT_BYTES'
    case 'dbdate': return 'DT_DBDATE'
    case 'dbtime': return 'DT_DBTIME'
    case 'dbtime2': return 'DT_DBTIME2'
    case 'dbtimestamp': case 'datetime': return 'DT_DBTIMESTAMP'
    case 'dbtimestamp2': return 'DT_DBTIMESTAMP2'
    case 'dbtimestampoffset': return 'DT_DBTIMESTAMPOFFSET'
    case 'date': return 'DT_DATE'
    case 'text': return 'DT_TEXT'
    case 'ntext': return 'DT_NTEXT'
    default: return trimmed
  }
}

function defaultColumnSampleValue(ssisType: string | undefined): string {
  const t = (ssisType ?? '').toUpperCase()
  if (t === 'DT_BOOL') return 'False'
  if (t === 'DT_I1' || t === 'DT_I2' || t === 'DT_I4' || t === 'DT_I8' || t === 'DT_UI1' || t === 'DT_UI2' || t === 'DT_UI4' || t === 'DT_UI8' || t === 'DT_R4' || t === 'DT_R8' || t === 'DT_NUMERIC' || t === 'DT_DECIMAL' || t === 'DT_CY') {
    return '0'
  }
  if (t === 'DT_DBDATE' || t === 'DT_DATE' || t === 'DT_DBTIMESTAMP' || t === 'DT_DBTIMESTAMP2' || t === 'DT_DBTIMESTAMPOFFSET') {
    return '2026-01-01'
  }
  if (t === 'DT_DBTIME' || t === 'DT_DBTIME2') return '00:00:00'
  if (t === 'DT_GUID') return '{00000000-0000-0000-0000-000000000000}'
  return ''
}

/**
 * The test values and, up to the limit of one request, the values of the variables the saved package does not have like this:
 * the columns of a Data Flow, unsaved variables and, without a package, all of them. Those the expression names come first.
 */
export function expressionOverrides({ expression, variables = [], savedPackage, typed = {} }: {
  readonly expression: string
  readonly variables?: readonly SsisExpressionVariableRef[]
  /** The backend reads the package's variables itself. */
  readonly savedPackage: boolean
  readonly typed?: SsisExpressionOverrides
}): SsisExpressionOverrides {
  const entries = Object.entries(typed).slice(0, ssisExpressionLimits.maxOverrides)
  const seen = new Set(entries.map(([token]) => overrideKey(token)))
  const exprLower = expression.toLowerCase()
  const named: typeof entries = []
  const others: typeof entries = []
  for (const variable of variables) {
    const isColumn = variable.scope === 'Column'
    if (!isColumn && savedPackage && !variable.unsaved) continue
    const token = formatVariableToken(variable.scope, variable.name)
    if (seen.has(overrideKey(token))) continue
    const dataType = normalizeSsisOverrideType(variable.dataType)
    const value = variable.isNull ? undefined : variable.valuePreview ?? (isColumn ? defaultColumnSampleValue(dataType) : undefined)
    if (value === undefined && !variable.isNull && !dataType) continue
    // One too long value would have the whole request refused.
    if (token.length > ssisExpressionLimits.maxOverrideKeyChars || (value?.length ?? 0) > ssisExpressionLimits.maxOverrideValueChars) continue
    seen.add(overrideKey(token))
    const entry = { ...(value !== undefined ? { value } : {}), isNull: variable.isNull ?? false, ...(dataType ? { dataType } : {}) }
    ;(isVariableReferencedInExpression(exprLower, variable.scope, variable.name) ? named : others).push([token, entry])
  }
  return Object.fromEntries([...entries, ...named, ...others].slice(0, ssisExpressionLimits.maxOverrides))
}
