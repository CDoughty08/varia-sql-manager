import { documentMaxChars, maxScriptCharacters } from '../../../shared/files/session'

/** Fraction of `documentMaxChars.sql` at which the query editor warns that the buffer is approaching the 5 MB save cap. */
export const saveLimitWarningRatio = 0.9
/** Serialized Cross-Engine split files add two `-- #Dialect: ...` header lines (~48 chars). */
export const crossEngineHeaderOverhead = 48

export type QuerySizeWarningKind = 'save-exceeded' | 'save-approaching' | 'selection-execute-exceeded' | 'execute-exceeded'

export interface QueryLengthSource {
  getModel?(id: string): { getValueLength?(): number } | undefined
  getSecondaryModel?(id: string): { getValueLength?(): number } | undefined
}

export interface QueryLengths {
  readonly documentChars: number
  readonly executeChars: number
}

/**
 * Measures a SQL tab's character lengths using Monaco's O(1) `getValueLength()`. In Cross-Engine split mode,
 * `documentChars` sums both panes plus header overhead (matching Save / hot exit) while `executeChars` takes the
 * larger pane (matching per-dialect execution).
 */
export function measureQueryLengths(documents: QueryLengthSource, tabId: string, crossSplit: boolean, fallbackLength?: number): QueryLengths | undefined {
  const primary = documents.getModel?.(tabId)
  const primaryLen = primary && typeof primary.getValueLength === 'function' ? primary.getValueLength() : undefined
  if (!crossSplit) {
    const length = primaryLen ?? fallbackLength
    return length !== undefined ? { documentChars: length, executeChars: length } : undefined
  }
  const secondary = documents.getSecondaryModel?.(tabId)
  const secondaryLen = secondary && typeof secondary.getValueLength === 'function' ? secondary.getValueLength() : undefined
  if (primaryLen === undefined && secondaryLen === undefined) {
    return fallbackLength !== undefined ? { documentChars: fallbackLength, executeChars: fallbackLength } : undefined
  }
  const left = primaryLen ?? 0
  const right = secondaryLen ?? 0
  return {
    documentChars: left + right + (secondary ? crossEngineHeaderOverhead : 0),
    executeChars: Math.max(left, right)
  }
}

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
  /** Fixed state-level sentence without live character counts, so screen readers announce transitions without per-keystroke chatter. */
  readonly announcement: string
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
    const baseAnnouncement = `This query exceeds the ${formatCount(saveLimit)}-character save limit (5 MB cap) and cannot be saved or kept by hot exit until shortened.`
    if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
      return {
        kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) also exceeds the ${formatCount(executeLimit)}-character execute limit; select a smaller range to run it.`,
        announcement: `${baseAnnouncement} The current selection also exceeds the ${formatCount(executeLimit)}-character execute limit.`
      }
    }
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
        message: `${base} You can still execute the current selection (${formatCount(selectionChars)} characters).`,
        announcement: `${baseAnnouncement} You can still execute the current selection.`
      }
    }
    return {
      kind: 'save-exceeded', tone: 'error', label: 'Exceeds 5 MB save limit',
      message: `${base} It also exceeds the ${formatCount(executeLimit)}-character execute limit${crossEngine ? '.' : '; select a smaller range to run part of it.'}`,
      announcement: `${baseAnnouncement} It also exceeds the ${formatCount(executeLimit)}-character execute limit.`
    }
  }

  if (documentChars >= saveApproachThreshold) {
    const base = `This query (${formatCount(documentChars)} characters) is approaching the ${formatCount(saveLimit)}-character save limit (5 MB cap) and exceeds the ${formatCount(executeLimit)}-character execute limit.`
    const baseAnnouncement = `This query is approaching the ${formatCount(saveLimit)}-character save limit (5 MB cap) and exceeds the ${formatCount(executeLimit)}-character execute limit.`
    if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
      return {
        kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) also exceeds the execute limit; select a smaller range to run it.`,
        announcement: `${baseAnnouncement} The current selection also exceeds the execute limit.`
      }
    }
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
        message: `${base} The current selection (${formatCount(selectionChars)} characters) can still be executed.`,
        announcement: `${baseAnnouncement} The current selection can still be executed.`
      }
    }
    return {
      kind: 'save-approaching', tone: 'warning', label: 'Approaching 5 MB save limit',
      message: crossEngine ? base : `${base} Select a smaller range to execute part of it.`,
      announcement: crossEngine ? baseAnnouncement : `${baseAnnouncement} Select a smaller range to execute part of it.`
    }
  }

  if (!crossEngine && selectionChars !== undefined && selectionChars > executeLimit) {
    return {
      kind: 'selection-execute-exceeded', tone: 'warning', label: 'Selection exceeds execute limit',
      message: `The selected text (${formatCount(selectionChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute.`,
      announcement: `The selected text exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute.`
    }
  }

  if (executeChars > executeLimit) {
    if (!crossEngine && selectionChars !== undefined && selectionChars <= executeLimit) {
      return {
        kind: 'execute-exceeded', tone: 'warning', label: 'Exceeds execute limit',
        message: `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. The current selection (${formatCount(selectionChars)} characters) is within the limit and can be executed.`,
        announcement: `This query exceeds the ${formatCount(executeLimit)}-character execute limit. The current selection is within the limit and can be executed.`
      }
    }
    return {
      kind: 'execute-exceeded', tone: 'warning', label: 'Exceeds execute limit',
      message: crossEngine
        ? `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit.`
        : `This query (${formatCount(executeChars)} characters) exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute part of it.`,
      announcement: crossEngine
        ? `This query exceeds the ${formatCount(executeLimit)}-character execute limit.`
        : `This query exceeds the ${formatCount(executeLimit)}-character execute limit. Select a smaller range to execute part of it.`
    }
  }

  return undefined
}
