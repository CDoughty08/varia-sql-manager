// The values an expression is evaluated with where they are not the saved package's own.
import type { SsisExpressionVariableRef } from './expression-hook.ts'
import { namesInExpression } from './expression-scope.ts'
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

/** The names an expression uses: its own and those in the expressions of the variables it names. */
function usedNames(expression: string, variables: readonly SsisExpressionVariableRef[]): ReadonlySet<string> {
  const used = new Set(namesInExpression(expression))
  const expressionsByName = new Map<string, string[]>()
  for (const { scope, name, expression: own } of variables) {
    if (own) for (const key of [`${scope}::${name}`, name]) expressionsByName.set(key.toLowerCase(), [...expressionsByName.get(key.toLowerCase()) ?? [], own])
  }
  // Goes on with the names added on the way.
  for (const name of used) for (const own of expressionsByName.get(name) ?? []) for (const other of namesInExpression(own)) used.add(other)
  return used
}

const namesVariable = (used: ReadonlySet<string>, { scope, name }: SsisExpressionVariableRef): boolean => used.has(`${scope}::${name}`.toLowerCase()) || used.has(name.toLowerCase())

function namesColumn(exprLower: string, name: string): boolean {
  const nameLower = name.toLowerCase()
  if (exprLower.includes(`[${nameLower}]`)) return true
  return /^[a-z_][a-z0-9_]*$/.test(nameLower) && new RegExp(`(?<![a-z0-9_])${nameLower}(?![a-z0-9_])`).test(exprLower)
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
    case 'dbtimestamp': return 'DT_DBTIMESTAMP'
    case 'dbtimestamp2': return 'DT_DBTIMESTAMP2'
    case 'dbtimestampoffset': return 'DT_DBTIMESTAMPOFFSET'
    case 'date': case 'datetime': return 'DT_DATE'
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
 * The test values and, up to the limits of one request, the values of the variables the saved package does not have like this:
 * the columns of a Data Flow, unsaved variables and, without a package, all of them. Those the expression uses come first; if
 * they do not all fit, `problem` says so, because the backend would take the saved values for the rest.
 */
export function expressionOverrides({ expression, variables = [], savedPackage, typed = {} }: {
  readonly expression: string
  readonly variables?: readonly SsisExpressionVariableRef[]
  /** The backend reads the package's variables itself. */
  readonly savedPackage: boolean
  readonly typed?: SsisExpressionOverrides
}): { readonly overrides: SsisExpressionOverrides; readonly problem?: string } {
  const entries = Object.entries(typed).slice(0, ssisExpressionLimits.maxOverrides)
  const seen = new Set(entries.map(([token]) => overrideKey(token)))
  const exprLower = expression.toLowerCase()
  const names = usedNames(expression, variables)
  const used: typeof entries = []
  const others: typeof entries = []
  const needed = new Set<string>()
  for (const variable of variables) {
    const isColumn = variable.scope === 'Column'
    if (!isColumn && savedPackage && !variable.unsaved) continue
    const token = formatVariableToken(variable.scope, variable.name)
    if (seen.has(overrideKey(token))) continue
    // The type of an Object variable has no DT_ name. That of a column is only not known, and is taken from its value.
    const dataType = !isColumn && variable.dataType === 'DT_UNKNOWN' ? 'Object' : normalizeSsisOverrideType(variable.dataType)
    const value = variable.sensitive ? undefined : (variable.expression ? variable.designValue : variable.valuePreview) ?? (isColumn ? defaultColumnSampleValue(dataType) : undefined)
    if (value === undefined && !dataType) continue
    seen.add(overrideKey(token))
    const isUsed = isColumn ? namesColumn(exprLower, variable.name) : namesVariable(names, variable)
    if (isUsed && !isColumn) needed.add(token)
    const entry = { ...(value !== undefined ? { value } : {}), isNull: false, ...(dataType ? { dataType } : {}), ...(variable.sensitive ? { sensitive: true as const } : variable.expression ? { expression: variable.expression } : {}) }
    ;(isUsed ? used : others).push([token, entry])
  }
  const charsOf = ({ value, expression: own }: SsisExpressionOverrideInput) => (value?.length ?? 0) + (own?.length ?? 0)
  let chars = entries.reduce((sum, [, entry]) => sum + charsOf(entry), 0)
  for (const [token, entry] of [...used, ...others]) {
    const length = charsOf(entry)
    // One too long value would have the whole request refused.
    if (entries.length < ssisExpressionLimits.maxOverrides && token.length <= ssisExpressionLimits.maxOverrideKeyChars
      && (entry.value?.length ?? 0) <= ssisExpressionLimits.maxOverrideValueChars && (entry.expression?.length ?? 0) <= ssisExpressionLimits.maxExpressionChars && chars + length <= ssisExpressionLimits.maxOverrideChars) {
      entries.push([token, entry])
      chars += length
    } else if (needed.has(token)) {
      return { overrides: {}, problem: 'This expression uses more unsaved values than a preview can take. Save the variables first.' }
    }
  }
  return { overrides: Object.fromEntries(entries) }
}
