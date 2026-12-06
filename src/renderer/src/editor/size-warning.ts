import { documentMaxChars, maxScriptCharacters } from '../../../shared/files/session'

/** Fraction of `documentMaxChars.sql` at which the query editor warns that the buffer is approaching the 5 MB save cap. */
export const saveLimitWarningRatio = 0.9

export type QuerySizeWarningKind = 'save-exceeded' | 'save-approaching' | 'selection-execute-exceeded' | 'execute-exceeded'

export interface QuerySizeWarningInput {
  /** Total character length of the query document (what Save and hot exit check against `documentMaxChars.sql`). */
  readonly documentChars: number
  /** Character length sent for execution when different from `documentChars` (e.g. max pane length in Cross-Engine split mode). */
  readonly executeChars?: number
  /** Character length of the current non-empty editor selection, if any. */
  readonly selectionChars?: number
  /** Cross-Engine queries always execute both full panes, so selecting a range does not shrink execution. */
  readonly crossEngine?: boolean
  readonly executeLimit?: number
  readonly saveLimit?: number
  readonly saveWarningRatio?: number
}

export interface QuerySizeWarningModel {
  readonly kind: QuerySizeWarningKind
  readonly tone: 'error' | 'warning'
  readonly label: string
  readonly message: string
}

const formatCount = (value: number) => value.toLocaleString('en-US')

/**
 * Evaluates whether a query tab's buffer or current selection exceeds the execute limit (`maxScriptCharacters`) or
 * approaches/exceeds the 5,000,000-character save limit (`documentMaxChars.sql`). Returns undefined for normal queries.
 */
export function querySizeWarning(input: QuerySizeWarningInput): QuerySizeWarningModel | undefined {
  const executeLimit = input.executeLimit ?? maxScriptCharacters
  const saveLimit = input.saveLimit ?? documentMaxChars.sql
  const ratio = input.saveWarningRatio ?? saveLimitWarningRatio
  const saveApproachThreshold = Math.floor(saveLimit * ratio)
  const documentChars = Math.max(0, input.documentChars)
  const executeChars = Math.max(0, input.executeChars ?? documentChars)
  const selectionChars = input.selectionChars !== undefined && input.selectionChars > 0 ? input.selectionChars : undefined
  const crossEngine = !!input.crossEngine

  if (documentChars > saveLimit) {
    const base = `This query (${formatCount(documentChars)} characters) exceeds the ${formatCount(saveLimit)}-character save limit (5 MB cap) and cannot be saved or kept by hot exit until shortened.`
    if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
      return {
        kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) also exceeds the ${formatCount(executeLimit)}-character execute limit; select a smaller range to run it.`
      }
    }
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
        message: `${base} You can still execute the current selection (${formatCount(selectionChars)} characters).`
      }
    }
    return {
      kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
      message: `${base} It also exceeds the ${formatCount(executeLimit)}-character execute limit${crossEngine ? '.' : '; select a smaller range to run part of it.'}`
    }
  }

  if (documentChars >= saveApproachThreshold) {
    const base = `This query (${formatCount(documentChars)} characters) is approaching the ${formatCount(saveLimit)}-character save limit (5 MB cap) and exceeds the ${formatCount(executeLimit)}-character execute limit.`
    if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
      return {
        kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) also exceeds the execute limit; select a smaller range to run it.`
      }
    }
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) can still be executed.`
      }
    }
    return {
      kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
      message: crossEngine ? base : `${base} Select a smaller range to execute part of it.`
    }
  }

  if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
    return {
      kind: 'selection-execute-exceeded', tone: 'warning', label: 'Selection exceeds execute limit',
      message: `The selected text (${formatCount(selectionChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute.`
    }
  }

  if (executeChars > executeLimit) {
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'execute-exceeded', tone: 'warning', label: 'Exceeds execute limit',
        message: `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. The current selection (${formatCount(selectionChars)} characters) is within the limit and can be executed.`
      }
    }
    return {
      kind: 'execute-exceeded', tone: 'warning', label: 'Exceeds execute limit',
      message: crossEngine
        ? `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit.`
        : `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute part of it.`
    }
  }

  return undefined
}
