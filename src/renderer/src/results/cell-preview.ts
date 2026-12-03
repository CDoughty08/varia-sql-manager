import type { ResultColumn } from '../../../shared/contracts'
import { clampSplitWidth } from '../kit/resizable-split'
import { gridLimits as g } from '../grid/constants'
import { formatJson, formatXml } from './doc-format'
import { formatCount } from './status'
import type { EntryKey } from './ResultsService'

export type PreviewLanguage = 'auto' | 'json' | 'xml' | 'sql' | 'plaintext'
export type ResolvedPreviewLanguage = 'json' | 'xml' | 'sql' | 'plaintext'
export type PreviewEol = '' | 'CRLF' | 'LF' | 'CR' | 'Mixed'

/** Cell Preview's width limits: the setting's range, keeping room for the grid and any sibling side panel. */
export const cellPreviewWidthBounds = { defaultWidth: 380, minWidth: 220, maxWidth: 900, minOtherWidth: 160, maxShare: 0.6 } as const

/** The width Cell Preview draws at, held to at most 60 % of the space left beside sibling drawers (Column Profile, Pivot). */
export const cellPreviewWidthIn = (width: number, results: number | undefined, beside = 0): number =>
  clampSplitWidth(width, cellPreviewWidthBounds, results === undefined ? undefined : Math.max(0, results - beside))

const sqlStarter = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|EXEC|EXECUTE|DECLARE|BEGIN|BACKUP|RESTORE|SET|USE|GRANT|REVOKE|TRUNCATE)\b/i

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
    // Bounded check: validate small/medium payloads cleanly; very large ones still highlight as JSON.
    if (trimmed.length > 65_536 || formatJson(trimmed, { maxChars: 131_072 }).formatted) return 'json'
  }
  if (first === 0x3c && last === 0x3e) {
    if (trimmed.length > 65_536 || formatXml(trimmed, { maxChars: 131_072 }).formatted) return 'xml'
  }
  if (sqlStarter.test(trimmed.slice(0, 512))) return 'sql'
  return 'plaintext'
}

/** Single-pass scan of line breaks and line count (no backtracking regex on large strings). */
export function inspectPreviewText(text: string): { readonly lines: number; readonly bytes: number; readonly eol: PreviewEol } {
  if (text.length === 0) return { lines: 0, bytes: 0, eol: '' }
  let lines = 1, crlf = false, lf = false, cr = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) { crlf = true; i++ }
      else cr = true
      lines++
    } else if (code === 0x0a) {
      lf = true
      lines++
    }
  }
  const kinds = (crlf ? 1 : 0) + (lf ? 1 : 0) + (cr ? 1 : 0)
  const eol: PreviewEol = kinds > 1 ? 'Mixed' : crlf ? 'CRLF' : lf ? 'LF' : cr ? 'CR' : ''
  const bytes = new TextEncoder().encode(text).length
  return { lines, bytes, eol }
}

/** Human-readable cell byte size (exact bytes under 1 KiB, KB under 1 MiB, MB above). */
export function formatPreviewBytes(bytes: number): string {
  if (bytes < 1024) return `${formatCount(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Pretty-prints JSON or XML when requested and within bounds; returns `{ text, formatted: false }` otherwise. */
export function formatPreviewContent(text: string, language: ResolvedPreviewLanguage, truncated: boolean): { readonly text: string; readonly formatted: boolean } {
  if (truncated || text.length === 0 || text.length > g.formattedChars) return { text, formatted: false }
  if (language === 'json') return formatJson(text)
  if (language === 'xml') return formatXml(text)
  return { text, formatted: false }
}

/** Sanitizes NUL bytes for clipboard writes (Windows CF_UNICODETEXT truncates at the first NUL), leaving every line break and tab verbatim. */
export function clipboardRawText(text: string): string {
  return text.includes('\0') ? text.replace(/\0/g, ' ') : text
}

/** Request sent when a user clicks a structured cell, double-clicks a cell, or picks Preview Cell from the grid menu. */
export interface CellPreviewRequest {
  readonly tabId: string
  readonly entry: EntryKey
  readonly row: number
  readonly column: number
}

class CellPreviewBus {
  private readonly listeners = new Set<(request: CellPreviewRequest) => void>()
  private readonly latest = new Map<string, CellPreviewRequest>()
  request(request: CellPreviewRequest): void {
    this.latest.set(request.tabId, request)
    for (const listener of this.listeners) listener(request)
  }
  /** Reads and clears a pending request for `tabId` (used when CellPreviewPanel mounts right after opening). */
  take(tabId: string): CellPreviewRequest | undefined {
    const found = this.latest.get(tabId)
    if (found) this.latest.delete(tabId)
    return found
  }
  subscribe(listener: (request: CellPreviewRequest) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

export const cellPreviewRequests = new CellPreviewBus()
