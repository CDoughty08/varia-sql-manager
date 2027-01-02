import { ssisDesignValueRefused } from '../ssis/values.ts'
import { ssisProjectParamType, ssisVariableType } from './data-types.ts'

export type SsisValueSurface = 'variable' | 'projectParam'

/** The fields of a row that can be marked. */
export type RowField = 'name' | 'type' | 'value'

/** What the backend refused about a row at the last save: kept with the row until the field is edited. */
export interface SsisRowRefusal {
  readonly field: 'name' | 'value'
  readonly message: string
}

export interface RowValidationIssue {
  readonly localKey: string
  /** The field of the row that is marked for it. */
  readonly field: RowField
  /** Names the row where `message` does not say which one it is. */
  readonly label?: string
  readonly message: string
}

/** What is wrong with each field of a row. A sensitive value has no field of its own, so its type is marked. */
export interface RowValidation {
  readonly nameError: string | null
  readonly typeError: string | null
  readonly valueError: string | null
}

export interface RowsValidation {
  readonly byKey: ReadonlyMap<string, RowValidation>
  /** What stops a save. An earlier refusal by the backend marks its row but does not: only the backend can tell whether it still holds. */
  readonly issues: readonly RowValidationIssue[]
  /** The one of them that a refused save asks about. */
  readonly refused?: RowValidationIssue
}

export const MAX_SSIS_NAME_CHARS = 256

// What `@[Namespace::Name]` cannot hold, and characters no XML file can.
const BREAKS_REFERENCE = /[[\]\p{Cc}\p{Cs}\uFFFE\uFFFF]|::/u

/** What is wrong with a name that `@[User::Name]` or `@[$Project::Name]` has to hold; null when nothing is. SsisDesignValidation.ValidateName has the same rule. */
export function validateSsisName(value: string, label: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return `${label} is required.`
  if (trimmed.length > MAX_SSIS_NAME_CHARS) return `${label} exceeds maximum length of ${MAX_SSIS_NAME_CHARS} characters.`
  return BREAKS_REFERENCE.test(trimmed) ? `${label} cannot contain [ ] :: or control characters.` : null
}

export function normalizeSsisBoolOption(raw: string | null | undefined): 'True' | 'False' | null {
  const trimmed = (raw ?? '').trim().toLowerCase()
  if (trimmed === '' || trimmed === 'false' || trimmed === '0') return 'False'
  if (trimmed === 'true' || trimmed === '1' || trimmed === '-1') return 'True'
  return null
}

const typeOf = (surface: SsisValueSurface, dataType: number) => surface === 'variable' ? ssisVariableType(dataType) : ssisProjectParamType(dataType)

export function validateSsisDesignValue(raw: string | null | undefined, surface: SsisValueSurface, dataType: number): string | null {
  if (raw === null || raw === undefined) return null
  const { name, ssisType } = typeOf(surface, dataType)
  if (name === 'Object' && raw.length) return 'Leave Design Value empty for an Object variable. Assign its value in a task.'
  return ssisDesignValueRefused(name, raw) ? `Value is not a valid ${name} (${ssisType}).` : null
}

interface ValidationInputRow {
  readonly localKey: string
  readonly name: string
  readonly dataType: number
  readonly value: string | null
  readonly sensitive: boolean
  readonly refusal?: SsisRowRefusal
}

export interface VariableValidationInputRow extends ValidationInputRow {
  readonly dtsId?: string
  readonly scopeId: string
  readonly scopeName: string
  readonly namespace: string
  readonly evaluateAsExpression: boolean
  readonly expression: string
}

export const ssisVariableLabel = (row: { readonly namespace: string; readonly name: string }) => `${row.namespace.trim() || 'User'}::${row.name.trim()}`
export const isSystemVariable = (row: { readonly namespace: string }) => row.namespace.trim().toLowerCase() === 'system'

/** Variables with the same key are duplicates: SSIS compares names without case. */
export const ssisVariableKey = (row: { readonly scopeId: string; readonly namespace: string; readonly name: string }) => `${row.scopeId}\0${ssisVariableLabel(row)}`.toLowerCase()

interface RowRules<R> {
  readonly surface: SsisValueSurface
  readonly noun: 'variable' | 'parameter'
  readonly label: (row: R) => string
  /** Rows with the same key are duplicates. */
  readonly key: (row: R) => string
  readonly duplicate: (row: R) => string
  readonly hasValue: (row: R) => boolean
  /** Whether the file has the row. */
  readonly stored: (row: R) => boolean
}

function validateRows<R extends ValidationInputRow>(rows: readonly R[], rules: RowRules<R>): RowsValidation {
  const byKey = new Map<string, RowValidation>()
  const issues: RowValidationIssue[] = []
  let refused: { readonly issue: RowValidationIssue; readonly key?: string } | undefined
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(rules.key(row), (counts.get(rules.key(row)) ?? 0) + 1)

  for (const [index, row] of rows.entries()) {
    const unnamed = row.name.trim() === '' ? `Enter a name for the ${rules.noun}.` : null
    const wrongName = unnamed ? null : validateSsisName(row.name, rules.noun === 'variable' ? 'Variable name' : 'Parameter name')
    const duplicate = !unnamed && !wrongName && counts.get(rules.key(row))! > 1 ? rules.duplicate(row) : null
    const nameError = unnamed ?? wrongName ?? duplicate
    const valueError = rules.hasValue(row) ? validateSsisDesignValue(row.value, rules.surface, row.dataType) : null
    const label = row.name.trim() ? rules.label(row) : `row ${index + 1}`
    if (nameError) {
      const issue: RowValidationIssue = { localKey: row.localKey, field: 'name', ...(wrongName ? { label } : {}), message: nameError }
      issues.push(issue)
      // Of rows with one name that is the one added last: renaming one that is in use breaks what refers to it.
      refused ??= { issue, ...(duplicate ? { key: rules.key(row) } : {}) }
      if (duplicate && refused.key === rules.key(row) && !rules.stored(row)) refused = { issue, key: refused.key }
    }
    if (valueError) {
      const issue: RowValidationIssue = { localKey: row.localKey, field: 'value', label, message: valueError }
      issues.push(issue)
      refused ??= { issue }
    }

    const earlier = (field: SsisRowRefusal['field']) => row.refusal?.field === field ? row.refusal.message : null
    byKey.set(row.localKey, {
      nameError: nameError ?? earlier('name'),
      typeError: row.sensitive ? earlier('value') : null,
      valueError: valueError ?? (row.sensitive ? null : earlier('value'))
    })
  }
  return { byKey, issues, ...(refused ? { refused: refused.issue } : {}) }
}

export function validateVariableRows(rows: readonly VariableValidationInputRow[]): RowsValidation {
  return validateRows(rows.filter(row => !isSystemVariable(row)), {
    surface: 'variable',
    noun: 'variable',
    label: ssisVariableLabel,
    key: ssisVariableKey,
    duplicate: row => `There is more than one variable ${ssisVariableLabel(row)} in the scope ${row.scopeName}. Rename or remove all but one.`,
    stored: row => !!row.dtsId,
    // An expression replaces the design value; the backend stores none that does not fit the type.
    hasValue: row => !row.sensitive && !(row.evaluateAsExpression && row.expression.trim().length > 0)
  })
}

export interface ParamValidationInputRow extends ValidationInputRow {
  readonly id?: string
  readonly originalName?: string
}

export function validateProjectParamRows(rows: readonly ParamValidationInputRow[]): RowsValidation {
  return validateRows(rows, {
    surface: 'projectParam',
    noun: 'parameter',
    label: row => `$Project::${row.name.trim()}`,
    key: row => row.name.trim().toLowerCase(),
    duplicate: row => `There is more than one parameter ${row.name.trim()}. Rename or remove all but one.`,
    stored: row => !!row.id || !!row.originalName,
    hasValue: row => !row.sensitive
  })
}

/** The row a failed save names and what to mark on it, when the backend's error says which (`ErrorDetails.row`, from 1). */
export function refusedRow<R extends ValidationInputRow>(rows: readonly R[], surface: SsisValueSurface, error: unknown): { readonly row: R, readonly refusal: SsisRowRefusal } | undefined {
  const { message, details } = (error ?? {}) as { readonly message?: string, readonly details?: { readonly row?: number, readonly field?: SsisRowRefusal['field'] } }
  const row = details?.row === undefined ? undefined : rows[details.row - 1]
  if (!row || !details?.field) return undefined
  if (details.field === 'name') return { row, refusal: { field: 'name', message: message || 'The name was refused.' } }
  const { name, ssisType } = typeOf(surface, row.dataType)
  return { row, refusal: { field: 'value', message: `${row.sensitive ? 'The secret value' : 'Value'} is not a valid ${name} (${ssisType}).` } }
}

/** What the backend refused, as an issue of the row under the name the notification gives it. */
export function refusedIssue({ row, refusal }: { readonly row: ValidationInputRow, readonly refusal: SsisRowRefusal }, label: string): RowValidationIssue {
  return { localKey: row.localKey, field: refusal.field === 'value' && row.sensitive ? 'type' : refusal.field, label, message: refusal.message }
}

const refusalInputs: Readonly<Record<SsisRowRefusal['field'], readonly string[]>> = {
  name: ['name', 'scopeId'],
  value: ['value', 'dataType', 'sensitive', 'clearSecret', 'expression']
}

/** The row's refusal after an edit: an edit of what was refused ends it. */
export function refusalAfterEdit(refusal: SsisRowRefusal | undefined, patch: object): SsisRowRefusal | undefined {
  return refusal && refusalInputs[refusal.field].some(key => key in patch) ? undefined : refusal
}

/** What the notification says of a refused save: why, and how many problems there are where the message does not stand by itself. */
export function formatRefusal(what: string, { label, message }: RowValidationIssue, count = 1): string {
  return label ? `Cannot save ${what}${count > 1 ? ` (${count} issues)` : ''}: ${label} — ${message}` : message
}
