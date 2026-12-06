import type { MessageEntry } from '../../../shared/contracts'
import type { ProviderId } from '../../../shared/providers'

export interface IndexedMessage {
  readonly entry: MessageEntry
  readonly originalIndex: number
}

export interface MessageLineSpan {
  readonly originalIndex: number
  /** 1-based inclusive line numbers in the Monaco messages model. */
  readonly startLine: number
  readonly endLine: number
  readonly kind: MessageEntry['kind']
  readonly line?: number
  readonly dialect?: ProviderId
  readonly targetKey?: string
  readonly targetPrefixLength: number
  readonly isTruncationNotice: boolean
}

export interface MessagesDocument {
  readonly text: string
  readonly lineCount: number
  readonly spans: readonly MessageLineSpan[]
  readonly errorSpans: readonly MessageLineSpan[]
  readonly firstErrorLine?: number
}

export interface LineRange {
  readonly startLineNumber: number
  readonly endLineNumber: number
}

const truncationPrefix = 'Messages were truncated'

/** Normalizes CRLF and stray CR to LF so line indices match Monaco's ITextModel line numbering 1-to-1. */
export function normalizeMessageText(text: string): string {
  const safe = typeof text === 'string' ? text : ''
  return safe.includes('\r') ? safe.replace(/\r\n?/g, '\n') : safe
}

/** Formats one message entry with its optional `[targetLabel] ` prefix for the Monaco text model. */
export function formatEntryText(entry: MessageEntry, targetLabel: string | undefined): { readonly text: string; readonly targetPrefixLength: number } {
  const raw = typeof entry === 'string' ? entry : entry?.text
  const normalized = normalizeMessageText(raw)
  if (!targetLabel) return { text: normalized, targetPrefixLength: 0 }
  const prefix = `[${targetLabel}] `
  return { text: prefix + normalized, targetPrefixLength: prefix.length }
}

function countLineBreaks(text: string): number {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++
  return count
}

/**
 * Builds the plain-text document and 1-based line spans for the Monaco Messages editor.
 * Keeps UI chrome (`Go to line` buttons, filter bars, BigQuery job cards) completely out of the model text
 * so `Ctrl+A` and `Ctrl+C` copy only clean message output.
 */
export function buildMessagesDocument(
  items: readonly IndexedMessage[],
  tail: readonly string[],
  targetLabels?: ReadonlyMap<string, string>
): MessagesDocument {
  const segments: string[] = []
  const spans: MessageLineSpan[] = []
  const errorSpans: MessageLineSpan[] = []
  let lineNumber = 1
  let firstErrorLine: number | undefined

  for (const { entry, originalIndex } of items) {
    const label = targetLabels && entry.targetKey ? (targetLabels.get(entry.targetKey) ?? entry.targetKey) : undefined
    const formatted = formatEntryText(entry, label)
    const startLine = lineNumber
    const endLine = startLine + countLineBreaks(formatted.text)
    const span: MessageLineSpan = {
      originalIndex,
      startLine,
      endLine,
      kind: entry.kind,
      ...entry.line !== undefined ? { line: entry.line } : {},
      ...entry.dialect !== undefined ? { dialect: entry.dialect } : {},
      ...entry.targetKey !== undefined ? { targetKey: entry.targetKey } : {},
      targetPrefixLength: formatted.targetPrefixLength,
      isTruncationNotice: entry.kind === 'info' && typeof entry.text === 'string' && entry.text.startsWith(truncationPrefix)
    }
    spans.push(span)
    if (entry.kind === 'error') {
      errorSpans.push(span)
      if (firstErrorLine === undefined) firstErrorLine = startLine
    }
    segments.push(formatted.text)
    lineNumber = endLine + 1
  }

  for (const line of tail) {
    const normalized = normalizeMessageText(line)
    segments.push(normalized)
    lineNumber += 1 + countLineBreaks(normalized)
  }

  return {
    text: segments.join('\n'),
    lineCount: segments.length === 0 ? 0 : lineNumber - 1,
    spans,
    errorSpans,
    ...firstErrorLine !== undefined ? { firstErrorLine } : {}
  }
}

/** Binary search over sorted `errorSpans` for the error covering `lineNumber`. */
export function findErrorSpanAtLine(errorSpans: readonly MessageLineSpan[], lineNumber: number): MessageLineSpan | undefined {
  let low = 0, high = errorSpans.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const span = errorSpans[mid]
    if (lineNumber < span.startLine) high = mid - 1
    else if (lineNumber > span.endLine) low = mid + 1
    else return span
  }
  return undefined
}

/** Returns located error spans whose header line falls within `visibleRanges` (with a small scroll buffer), capped to keep widget DOM lean. */
export function visibleErrorSpansWithLine(
  errorSpans: readonly MessageLineSpan[],
  visibleRanges: readonly LineRange[],
  maxWidgets = 32,
  bufferLines = 2
): readonly MessageLineSpan[] {
  if (errorSpans.length === 0 || visibleRanges.length === 0 || maxWidgets <= 0) return []
  const result: MessageLineSpan[] = []
  const seen = new Set<number>()
  for (const range of visibleRanges) {
    const minLine = Math.max(1, range.startLineNumber - bufferLines)
    const maxLine = range.endLineNumber + bufferLines
    // Binary search for the first error span with startLine >= minLine.
    let low = 0, high = errorSpans.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (errorSpans[mid].startLine < minLine) low = mid + 1
      else high = mid
    }
    for (let i = low; i < errorSpans.length && errorSpans[i].startLine <= maxLine; i++) {
      const span = errorSpans[i]
      if (span.line === undefined || seen.has(span.originalIndex)) continue
      seen.add(span.originalIndex)
      result.push(span)
      if (result.length >= maxWidgets) return result
    }
  }
  return result
}
