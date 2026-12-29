import type { ResultColumn } from '../../../shared/contracts'
import { clampSplitWidth } from '../kit/resizable-split'
import { gridLimits as g } from '../grid/constants'
import { formatJson, formatXml, type Formatted, type FormatRefusal } from './doc-format'
import { formatCount, plural } from './status'
import type { ResultHandle } from './ResultClient'
import type { EntryKey } from './ResultsService'

export type PreviewLanguage = 'auto' | 'json' | 'xml' | 'sql' | 'plaintext'
export type ResolvedPreviewLanguage = 'json' | 'xml' | 'sql' | 'plaintext'
export type PreviewEol = '' | 'CRLF' | 'LF' | 'CR' | 'Mixed'

/** Threshold above which JSON/XML pretty-printing and deep sniffing offload to the results worker. */
export const previewWorkerThreshold = 32_768

/** Cell Preview's width limits: the setting's range, keeping room for the grid and any sibling side panel. */
export const cellPreviewWidthBounds = { defaultWidth: 380, minWidth: 220, maxWidth: 900, minOtherWidth: 160, maxShare: 0.6 } as const

/** The width Cell Preview draws at, held to at most 60 % of the space left beside sibling drawers (Column Profile, Pivot). */
export const cellPreviewWidthIn = (width: number, results: number | undefined, beside = 0): number =>
  clampSplitWidth(width, cellPreviewWidthBounds, results === undefined ? undefined : Math.max(0, results - beside))

const sqlStarter = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:SELECT\b[\s\S]*\bFROM\b|SELECT\s+(?:TOP\b|DISTINCT\b|\*|@@|@\w|\d|N?')|WITH\s+(?:RECURSIVE\s+)?[\w[\]`"]+\s+(?:\([^)]*\)\s+)?AS\s*\(|INSERT\s+INTO\b|UPDATE\s+[\w.[\]`"]+\s+SET\b|DELETE\s+(?:FROM\b|TOP\b)|MERGE\s+INTO\b|(?:CREATE|ALTER|DROP|TRUNCATE)\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|PROC(?:EDURE)?|FUNCTION|INDEX|DATABASE|SCHEMA|TRIGGER|TYPE|LOGIN|USER|ROLE|SYNONYM|SEQUENCE)\b|EXEC(?:UTE)?\s+(?:[\w.[\]`"]+\.[\w[\]`"]+|@\w|sp_|xp_)|DECLARE\s+@\w|BEGIN\s+(?:TRAN(?:SACTION)?|TRY|CATCH)\b|SET\s+(?:@\w|NOCOUNT|ANSI_|QUOTED_|TRANSACTION|IDENTITY_INSERT|ARITHABORT|XACT_ABORT|LOCK_TIMEOUT)\b)/i
const xmlStarter = /^<(?:[A-Za-z_][\w:.-]*|\?xml\b|!--)/

function isValidJson(text: string): boolean {
  try { JSON.parse(text); return true } catch { return false }
}

function isLikelyXml(trimmed: string): boolean {
  if (!xmlStarter.test(trimmed)) return false
  // Fast non-allocating check: verify closing tag or self-closing ending without running a full pretty-printer.
  if (trimmed.endsWith('/>') || trimmed.endsWith('-->') || trimmed.endsWith('?>')) return true
  const close = trimmed.lastIndexOf('</')
  return close > 0 && trimmed.indexOf('>', close + 2) === trimmed.length - 1
}

/** Fast bounded sniff of a cell's syntax language from its column role and text prefix. */
export function detectPreviewLanguage(column: Pick<ResultColumn, 'role' | 'wire'> | undefined, text: string): ResolvedPreviewLanguage {
  if (!column) return 'plaintext'
  if (column.role === 'json') return 'json'
  if (column.role === 'xml' || column.role === 'plan') return 'xml'
  if (column.wire === 'binary' || text.length === 0) return 'plaintext'
  const trimmed = text.trim()
  if (trimmed.length === 0) return 'plaintext'
  const first = trimmed.charCodeAt(0), last = trimmed.charCodeAt(trimmed.length - 1)
  if ((first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)) {
    // Validate up to the worker threshold via JSON.parse (no indentation expansion cliff or double-formatting);
    // larger JSON-shaped payloads still highlight as JSON and offload formatting to the worker.
    if (trimmed.length > previewWorkerThreshold || isValidJson(trimmed)) return 'json'
  }
  if (first === 0x3c && last === 0x3e) {
    if (isLikelyXml(trimmed)) return 'xml'
  }
  if (sqlStarter.test(trimmed.slice(0, 512))) return 'sql'
  return 'plaintext'
}

/** Zero-allocation single-pass scan of line count, UTF-8 byte count, and EOL style. */
export function inspectPreviewText(text: string): { readonly lines: number; readonly bytes: number; readonly eol: PreviewEol } {
  if (text.length === 0) return { lines: 0, bytes: 0, eol: '' }
  let lines = 1, bytes = 0, crlf = false, lf = false, cr = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x0d) {
      bytes += 1
      if (text.charCodeAt(i + 1) === 0x0a) { crlf = true; bytes += 1; i++ }
      else cr = true
      lines++
    } else if (code === 0x0a) {
      bytes += 1
      lf = true
      lines++
    } else if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++ }
      else bytes += 3
    } else {
      bytes += 3
    }
  }
  const kinds = (crlf ? 1 : 0) + (lf ? 1 : 0) + (cr ? 1 : 0)
  const eol: PreviewEol = kinds > 1 ? 'Mixed' : crlf ? 'CRLF' : lf ? 'LF' : cr ? 'CR' : ''
  return { lines, bytes, eol }
}

/** Human-readable cell byte size (exact bytes under 1 KiB, KB under 1 MiB, MB above). */
export function formatPreviewBytes(bytes: number): string {
  if (bytes < 1024) return `${formatCount(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** The value's size as the bar shows it: a binary value's stored bytes, which the text spells as `0x` and two digits each,
 *  and any other's lines and UTF-8 bytes. A cut value says that it is only the first of them. */
export function previewSizeText(column: Pick<ResultColumn, 'wire'>, raw: { readonly text: string; readonly truncated: boolean }, lines: number, bytes: number): string {
  const first = raw.truncated ? 'first ' : ''
  if (column.wire === 'binary') return first + formatPreviewBytes(Math.max(0, raw.text.length - 2) / 2)
  return `${formatCount(lines)} ${plural(lines, 'line')} · ${first}${formatPreviewBytes(bytes)}`
}

/** Pretty-prints JSON or XML when requested and within bounds; returns `{ text, formatted: false }` otherwise. */
export function formatPreviewContent(text: string, language: ResolvedPreviewLanguage, truncated: boolean): Formatted {
  if (truncated || text.length === 0) return { text, formatted: false }
  if (language === 'json') return formatJson(text)
  if (language === 'xml') return formatXml(text)
  return { text, formatted: false }
}

/** Why the shown value has no Pretty view, for the button that is off. `tried` is what formatting it gave; a long pinned
 *  value is not formatted again, so it has none in a language chosen since. */
export function unformattedReason(raw: { readonly text: string; readonly truncated: boolean }, language: ResolvedPreviewLanguage, tried: { readonly lang: 'json' | 'xml'; readonly refused?: FormatRefusal; readonly failed?: boolean } | undefined): string {
  if (language !== 'json' && language !== 'xml') return 'Only JSON and XML values can be formatted'
  if (raw.truncated) return 'A truncated value cannot be formatted'
  if (raw.text.length === 0) return 'Nothing to format'
  if (raw.text.length > g.formattedChars) return 'Too large to format'
  if (tried?.lang !== language) return 'Unpin the value to format it'
  if (tried.failed) return 'The value could not be read for formatting'
  if (tried.refused) return tried.refused === 'size' ? 'Too large to format' : 'Nested too deeply to format'
  return `Not valid ${language === 'json' ? 'JSON' : 'XML'}, so it cannot be formatted`
}

/** Whether a shown preview value is too long without an early line break for Monaco to wrap smoothly. */
export function isUnwrappablePreviewText(text: string): boolean {
  return text.length > g.documentBracketChars && !text.slice(0, g.documentFirstChunk).includes('\n')
}

/** Tooltip explaining why Word Wrap is disabled for a large single-line value. Pretty helps only where its text (`pretty`) has early line breaks. */
export function wordWrapUnavailableReason(pretty: string | undefined): string {
  return pretty !== undefined && !isUnwrappablePreviewText(pretty)
    ? 'This value is too long to wrap. Choose Pretty to break it into lines.'
    : 'This value is too long to wrap.'
}

/** Sanitizes NUL bytes for clipboard writes (Windows CF_UNICODETEXT truncates at the first NUL), leaving every line break and tab verbatim. */
export function clipboardRawText(text: string): string {
  return text.includes('\0') ? text.replace(/\0/g, ' ') : text
}

/** Where a chunk starting at `at` ends: never inside a surrogate pair or a CRLF, matching DocumentService. */
export function previewChunkEnd(text: string, at: number, size: number = g.documentChunk): number {
  let end = Math.min(text.length, at + size)
  if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
  if (end < text.length && text.charCodeAt(end - 1) === 13 && text.charCodeAt(end) === 10) end--
  return end
}

/** A row number can name a different value after a view or BigQuery residence changes. */
export function previewSource(handle: ResultHandle): string {
  const key = handle.key
  return [key?.generation, key?.resultId, key?.view, handle.getSnapshot().revision ?? 0].join(':')
}

/** Request sent when a user clicks a structured cell, double-clicks a cell, or picks Preview Cell from the grid menu. */
export interface CellPreviewRequest {
  readonly tabId: string
  readonly entry: EntryKey
  readonly row: number
  readonly column: number
  readonly source?: string
}

interface ListenerEntry {
  readonly tabId?: string
  readonly fn: (request: CellPreviewRequest) => void
}

class CellPreviewBus {
  private readonly listeners = new Set<ListenerEntry>()
  private readonly latest = new Map<string, CellPreviewRequest>()
  request(request: CellPreviewRequest): void {
    let delivered = false
    for (const entry of this.listeners) {
      if (entry.tabId === undefined || entry.tabId === request.tabId) {
        entry.fn(request)
        if (entry.tabId === request.tabId) delivered = true
      }
    }
    // Only buffer for an unmounted panel; a mounted panel for this tab already consumed it.
    if (delivered) this.latest.delete(request.tabId)
    else this.latest.set(request.tabId, request)
  }
  peek(tabId: string): CellPreviewRequest | undefined { return this.latest.get(tabId) }
  pending(tabId: string): boolean { return this.latest.has(tabId) }
  clearAll(): void { this.latest.clear() }
  /** Reads and clears a pending request for `tabId` (used when CellPreviewPanel mounts right after opening). */
  take(tabId: string): CellPreviewRequest | undefined {
    const found = this.latest.get(tabId)
    if (found) this.latest.delete(tabId)
    return found
  }
  /** Drops any buffered request for `tabId` (when a query re-runs or its tab closes). */
  clear(tabId: string, entry?: EntryKey): void {
    if (entry === undefined || this.latest.get(tabId)?.entry === entry) this.latest.delete(tabId)
  }
  subscribe(listener: (request: CellPreviewRequest) => void, tabId?: string): () => void {
    const entry: ListenerEntry = { tabId, fn: listener }
    this.listeners.add(entry)
    return () => { this.listeners.delete(entry) }
  }
}

export const cellPreviewRequests = new CellPreviewBus()
