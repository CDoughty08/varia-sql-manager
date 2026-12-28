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
  readonly label: string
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
}

export const MAX_SSIS_NAME_CHARS = 256

// What `@[Namespace::Name]` cannot hold, and characters no XML file can.
const BREAKS_REFERENCE = /[[\]\p{Cc}\p{Cs}\uFFFE\uFFFF]|::/u

/** What is wrong with a name that `@[User::Name]` or `@[$Project::Name]` has to hold; null when nothing is. SsisDesignValidation.ValidateName has the same rule. */
export function validateSsisName(value: string, label: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return `${label} is required.`
  if (trimmed.length > MAX_SSIS_NAME_CHARS) return `${label} exceeds maximum length of ${MAX_SSIS_NAME_CHARS} characters.`
  return BREAKS_REFERENCE.test(trimmed) ? `${label} cannot contain '[', ']', '::' or control characters.` : null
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
  readonly scopeId: string
  readonly scopeName: string
  readonly namespace: string
  readonly evaluateAsExpression: boolean
  readonly expression: string
}

const variableLabel = (row: Pick<VariableValidationInputRow, 'namespace' | 'name'>) => `${row.namespace.trim() || 'User'}::${row.name.trim()}`

interface RowRules<R> {
  readonly surface: SsisValueSurface
  readonly nameLabel: string
  readonly label: (row: R) => string
  /** Rows with the same key are duplicates. */
  readonly key: (row: R) => string
  readonly duplicate: (row: R) => string
  readonly hasValue: (row: R) => boolean
}

function validateRows<R extends ValidationInputRow>(rows: readonly R[], rules: RowRules<R>): RowsValidation {
  const byKey = new Map<string, RowValidation>()
  const issues: RowValidationIssue[] = []
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(rules.key(row), (counts.get(rules.key(row)) ?? 0) + 1)

  for (const [index, row] of rows.entries()) {
    const nameError = validateSsisName(row.name, rules.nameLabel) ?? (counts.get(rules.key(row))! > 1 ? rules.duplicate(row) : null)
    const valueError = rules.hasValue(row) ? validateSsisDesignValue(row.value, rules.surface, row.dataType) : null
    const label = row.name.trim() ? rules.label(row) : `row ${index + 1}`
    if (nameError) issues.push({ localKey: row.localKey, field: 'name', label, message: nameError })
    if (valueError) issues.push({ localKey: row.localKey, field: 'value', label, message: valueError })

    const refused = (field: SsisRowRefusal['field']) => row.refusal?.field === field ? row.refusal.message : null
    byKey.set(row.localKey, {
      nameError: nameError ?? refused('name'),
      typeError: row.sensitive ? refused('value') : null,
      valueError: valueError ?? (row.sensitive ? null : refused('value'))
    })
  }
  return { byKey, issues }
}

export function validateVariableRows(rows: readonly VariableValidationInputRow[]): RowsValidation {
  return validateRows(rows, {
    surface: 'variable',
    nameLabel: 'Variable name',
    label: variableLabel,
    key: row => `${row.scopeId}\0${variableLabel(row)}`.toLowerCase(),
    duplicate: row => `Duplicate variable '${variableLabel(row)}' in scope '${row.scopeName}'.`,
    // An expression replaces the design value; the backend stores none that does not fit the type.
    hasValue: row => !row.sensitive && !(row.evaluateAsExpression && row.expression.trim().length > 0)
  })
}

export function validateProjectParamRows(rows: readonly ValidationInputRow[]): RowsValidation {
  return validateRows(rows, {
    surface: 'projectParam',
    nameLabel: 'Parameter name',
    label: row => `$Project::${row.name.trim()}`,
    key: row => row.name.trim().toLowerCase(),
    duplicate: row => `Duplicate project parameter name '${row.name.trim()}'.`,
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

export function formatValidationSummary(surface: string, issues: readonly RowValidationIssue[]): string {
  const first = issues[0]
  if (!first) return ''
  return `Cannot save ${surface}${issues.length > 1 ? ` (${issues.length} issues)` : ''}: ${first.label} — ${first.message}`
}
