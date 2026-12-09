/**
 * Bounded, privacy-first in-memory diagnostics (zero disk writes).
 * Captures only fixed-format process/backend events and sanitized error names + stack frames: never SQL text, object
 * names, cell values, credentials, connection strings, error messages, or user filesystem paths.
 */

export const diagnosticsLimits = {
  /** Maximum events retained per in-memory ring before evicting the oldest entry. */
  maxEvents: 64,
  /** Maximum stack frames retained per error entry. */
  maxStackFrames: 12,
  /** Maximum characters per sanitized stack frame line. */
  maxFrameChars: 160,
  /** Maximum characters for a sanitized error name. */
  maxNameChars: 64,
  /** Maximum characters for a fixed error code token. */
  maxCodeChars: 48,
  /** Maximum characters for a formatted diagnostics report copied to the clipboard. */
  maxReportChars: 65_536
} as const

export interface SanitizedError {
  readonly name: string
  readonly code?: string
  readonly stack: readonly string[]
}

export interface RendererDiagnosticEntry extends SanitizedError {
  readonly at: string
}

export type MainDiagnosticEvent =
  | { readonly at: string; readonly kind: 'main.unhandledRejection'; readonly errorName: string; readonly errorCode?: string; readonly stack: readonly string[] }
  | { readonly at: string; readonly kind: 'renderer.gone'; readonly source: 'event' | 'watchdog'; readonly reason?: string; readonly exitCode?: number }
  | { readonly at: string; readonly kind: 'backend.loss'; readonly generation: number; readonly status: 'restarting' | 'failed'; readonly reason: string; readonly connections: number; readonly queries: number }
  | { readonly at: string; readonly kind: 'backend.error'; readonly source: 'backend' | 'ssisHost'; readonly method: string; readonly code: string; readonly exception?: string }

export interface MainDiagnosticsSnapshot {
  readonly appVersion: string
  readonly electronVersion: string
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly backend: string
  readonly events: readonly MainDiagnosticEvent[]
  readonly dropped: number
}

const safeNamePattern = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const safeCodePattern = /^[A-Z][A-Z0-9_]{0,47}$/
const safeReasonPattern = /^[A-Za-z0-9_.-]{1,48}$/
const safeMethodPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
// Matches ErrorDetailsLimits.Summary(error): `Namespace.TypeName (0xHEX8)` segments joined by ` > ` (up to 4 segments).
const safeExceptionSegmentPattern = /^[A-Za-z_][A-Za-z0-9_.+`]{0,127} \(0x[0-9a-fA-F]{8}\)$/
const sensitiveFramePattern = /(?:password|pwd|secret|token|bearer|apikey|api_key|connection\s*string|data\s*source|user\s*id|integrated\s*security|eyJ[A-Za-z0-9_-]{8,})/i

/**
 * Extracts a safe fixed-format error name without ever capturing `error.message` or raw rejected values.
 * A rejected string or plain object records only its JavaScript type (`NonError(string)`).
 */
export function sanitizeErrorName(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const raw = (error as { name?: unknown }).name
    if (typeof raw === 'string') {
      const trimmed = raw.trim().slice(0, diagnosticsLimits.maxNameChars)
      if (safeNamePattern.test(trimmed)) return trimmed
    }
    const ctor = (error as { constructor?: { name?: unknown } }).constructor?.name
    if (typeof ctor === 'string') {
      const trimmed = ctor.trim().slice(0, diagnosticsLimits.maxNameChars)
      if (safeNamePattern.test(trimmed)) return trimmed
    }
    return 'Error'
  }
  return `NonError(${typeof error})`
}

/** Extracts an allowlisted uppercase error code token (such as `ENOENT` or `BACKEND_LOST`), never arbitrary text. */
export function sanitizeErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const raw = (error as { code?: unknown }).code
  if (typeof raw !== 'string') return undefined
  return safeCodePattern.test(raw) ? raw.slice(0, diagnosticsLimits.maxCodeChars) : undefined
}

/** Extracts a safe short reason token (such as Chromium's `render-process-gone` reason). */
export function sanitizeReasonToken(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined
  const trimmed = reason.trim()
  return safeReasonPattern.test(trimmed) ? trimmed : undefined
}

/** Extracts a safe fixed RPC method identifier (such as `ssisStudio.loadPackageGraph`), never user paths or SQL. */
export function sanitizeMethodToken(method: unknown): string | undefined {
  if (typeof method !== 'string') return undefined
  const trimmed = method.trim()
  return safeMethodPattern.test(trimmed) ? trimmed : undefined
}

/** Extracts a safe backend exception type chain summary (such as `System.InvalidOperationException (0x80131509)`), never messages. */
export function sanitizeExceptionSummary(exception: unknown): string | undefined {
  if (typeof exception !== 'string') return undefined
  const trimmed = exception.trim()
  if (!trimmed || trimmed.length > 512 || sensitiveFramePattern.test(trimmed)) return undefined
  const segments = trimmed.split(' > ')
  if (segments.length === 0 || segments.length > 4) return undefined
  for (const seg of segments) {
    if (!safeExceptionSegmentPattern.test(seg)) return undefined
  }
  return trimmed
}

const v8FunctionPattern = /^(?:(?:async|new)\s+)?[A-Za-z0-9_$<>.[\]]+(?:\s+\[as\s+[A-Za-z0-9_$<>.[\]]+\])?$/
const v8LocationEndPattern = /^(.+)(:\d+(?::\d+)?)$/

function isValidStackLocation(raw: string): boolean {
  if (raw === '<anonymous>' || raw === 'native') return true
  const match = v8LocationEndPattern.exec(raw)
  if (!match) return false
  const pathPart = match[1]
  if (!pathPart) return false
  if (/^(?:app:\/\/varia\/|https?:\/\/|file:\/\/\/|node:)/i.test(pathPart)) return !/\s/.test(pathPart)
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(pathPart)) return true
  // Bare relative module/filename with no whitespace (never multi-word prose/SQL).
  return !/\s/.test(pathPart) && /[/.]/.test(pathPart)
}

/** Strips absolute OS paths, URL origins, query strings, and usernames from a stack location, keeping only app-relative or basename:line:col. */
function sanitizeLocation(raw: string): string {
  if (raw === '<anonymous>' || raw === 'native') return raw
  // Preserve trailing :line or :line:col before stripping query strings or fragments.
  const lineCol = /:\d+(?::\d+)?$/.exec(raw)?.[0] ?? ''
  const pathOnly = lineCol ? raw.slice(0, -lineCol.length) : raw
  let cleaned = pathOnly.replace(/[?#][^\s)]*/g, '')
  if (/^node:/i.test(cleaned)) return cleaned + lineCol
  // Strip protocol origins (app://varia/, http://localhost:5173/, file:///).
  const fromAppOrigin = /^app:\/\/varia\//i.test(cleaned)
  cleaned = cleaned.replace(/^(?:app:\/\/varia\/|https?:\/\/[^/\s)]+\/|file:\/\/\/)/i, '')
  const normalized = cleaned.replaceAll('\\', '/')
  if (fromAppOrigin && normalized) return normalized + lineCol
  // Anchor to the LAST src/, out/, or node_modules/ segment so an ancestor directory like /Users/alice/src/private-client/ never leaks.
  const relativeMatch = /(?:^|.*\/)((?:src|out|node_modules)\/[^\s)]+)$/i.exec(normalized)
  if (relativeMatch) return relativeMatch[1] + lineCol
  // Strip any remaining absolute drive/root/UNC path to just the file basename + :line:col.
  if (/^(?:[A-Za-z]:\/|\/\/|\/)/.test(normalized) || normalized.includes('/')) {
    const lastSlash = normalized.lastIndexOf('/')
    return (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized) + lineCol
  }
  return normalized + lineCol
}

/**
 * Extracts and sanitizes only strict V8 `at ...` stack frames from an Error. Line 0 (`ErrorName: <message>`) and any
 * multiline message lines (even ones starting with `at `) are dropped unconditionally so SQL, object names, credentials,
 * hostnames, and connection strings can never appear.
 */
export function sanitizeErrorStack(error: unknown): string[] {
  if (error === null || typeof error !== 'object') return []
  const stack = (error as { stack?: unknown }).stack
  if (typeof stack !== 'string' || !stack) return []
  const frames: string[] = []
  for (const rawLine of stack.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('at ')) continue
    let body = trimmed.slice(3).trim()
    if (!body) continue
    // Format: `fnName (location)` or bare `[async ]location`.
    const paren = /^(.+?)\s+\(([^()]+)\)$/.exec(body)
    if (paren) {
      const fn = paren[1].trim()
      const rawLoc = paren[2].trim()
      if (!v8FunctionPattern.test(fn) || !isValidStackLocation(rawLoc)) continue
      const loc = sanitizeLocation(rawLoc)
      const safeFn = sensitiveFramePattern.test(fn) || fn.includes('=') ? '<redacted>' : fn.slice(0, 64)
      body = `${safeFn} (${loc})`
    } else {
      const asyncPrefix = body.startsWith('async ') ? 'async ' : ''
      const rawLoc = asyncPrefix ? body.slice(6).trim() : body
      if (!isValidStackLocation(rawLoc)) continue
      body = `${asyncPrefix}${sanitizeLocation(rawLoc)}`
    }
    if (sensitiveFramePattern.test(body)) body = '<redacted>'
    frames.push(`at ${body}`.slice(0, diagnosticsLimits.maxFrameChars))
    if (frames.length >= diagnosticsLimits.maxStackFrames) break
  }
  return frames
}

export function sanitizeErrorForDiagnostics(error: unknown): SanitizedError {
  const name = sanitizeErrorName(error)
  const code = sanitizeErrorCode(error)
  const stack = sanitizeErrorStack(error)
  return { name, ...(code ? { code } : {}), stack }
}

/** Bounded FIFO in-memory ring buffer. Evicts the oldest entry when full and counts evicted entries. */
export class DiagnosticsRing<T> {
  private readonly items: T[] = []
  private evicted = 0
  constructor(readonly capacity: number = diagnosticsLimits.maxEvents) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('DiagnosticsRing capacity must be a positive integer.')
  }
  push(entry: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift()
      this.evicted++
    }
    this.items.push(entry)
  }
  entries(): readonly T[] { return [...this.items] }
  get size(): number { return this.items.length }
  get dropped(): number { return this.evicted }
  clear(): void { this.items.length = 0; this.evicted = 0 }
}

function formatMainEvent(event: MainDiagnosticEvent): string[] {
  switch (event.kind) {
    case 'main.unhandledRejection': {
      const head = `  [${event.at}] main.unhandledRejection: ${event.errorName}${event.errorCode ? ` (${event.errorCode})` : ''}`
      return [head, ...event.stack.map(frame => `    ${frame}`)]
    }
    case 'renderer.gone': {
      const parts = [`source=${event.source}`]
      if (event.reason) parts.push(`reason=${event.reason}`)
      if (event.exitCode !== undefined) parts.push(`exitCode=${event.exitCode}`)
      return [`  [${event.at}] renderer.gone: ${parts.join(', ')}`]
    }
    case 'backend.loss':
      return [`  [${event.at}] backend.loss: generation=${event.generation}, status=${event.status}, reason=${event.reason}, connections=${event.connections}, queries=${event.queries}`]
    case 'backend.error': {
      const parts = [`source=${event.source}`, `method=${event.method}`, `code=${event.code}`]
      if (event.exception) parts.push(`exception=${event.exception}`)
      return [`  [${event.at}] backend.error: ${parts.join(', ')}`]
    }
  }
}

function formatRendererError(entry: RendererDiagnosticEntry): string[] {
  const head = `  [${entry.at}] ${entry.name}${entry.code ? ` (${entry.code})` : ''}`
  return [head, ...entry.stack.map(frame => `    ${frame}`)]
}

/** Composes the plain-text diagnostics report for Help › Copy Diagnostics (bounded, zero sensitive data). */
export function formatDiagnosticsReport(
  main: MainDiagnosticsSnapshot,
  renderer: { readonly entries: readonly RendererDiagnosticEntry[]; readonly dropped?: number }
): string {
  const lines: string[] = [
    'Varia SQL Manager Diagnostics',
    `App version: ${main.appVersion}`,
    `Electron: ${main.electronVersion}; Node: ${main.nodeVersion}`,
    `OS: ${main.platform} ${main.arch}`,
    '',
    'Backend:',
    ...main.backend.split('\n').map(line => `  ${line}`),
    '',
    `Main process events (${main.events.length}${main.dropped ? `, ${main.dropped} older omitted` : ''}):`,
    ...(main.events.length ? main.events.flatMap(formatMainEvent) : ['  none']),
    '',
    `Renderer unexpected errors (${renderer.entries.length}${renderer.dropped ? `, ${renderer.dropped} older omitted` : ''}):`,
    ...(renderer.entries.length ? renderer.entries.flatMap(formatRendererError) : ['  none'])
  ]
  const report = lines.join('\n')
  if (report.length <= diagnosticsLimits.maxReportChars) return report
  const suffix = '\n… (diagnostics truncated to limit)'
  return report.slice(0, diagnosticsLimits.maxReportChars - suffix.length) + suffix
}
