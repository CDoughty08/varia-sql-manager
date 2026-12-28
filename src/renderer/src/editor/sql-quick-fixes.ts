import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import {
  DEFAULT_EXPAND_STAR_CAP,
  expandStarTarget,
  findStarsInQuery,
  hasBigQueryPivotOperator,
  matchStarAtRange,
  type BigQueryHintOverrides,
  type ExpandStarDefaults,
  type ExpandStarDialect,
  type ExpandStarIndexState,
  type ExpandStarResult,
  type ExpandStarStatus,
  type StarTarget
} from '../../../shared/completion/expand-star'
import { LookupCache, type LookupAskOptions } from '../../../shared/completion/lookup-cache'
import type { IndexLookup } from '../../../shared/completion/model'
import { sanitizeFormatDatabase, type FormatSqlRange, type SqlFormatStyleOverrides } from '../../../shared/formatting'
import { commandDescriptor } from '../../../shared/commands/catalog'
import { languageLimits } from '../../../shared/language-service'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import { resolveHotStars, type QueryHintStar } from './query-hint-stars'
export type { QueryHintStar } from './query-hint-stars'
import type { LanguageLookupPath } from '../../../shared/language-lookup'
import { maxScriptCharacters } from '../../../shared/files/session'
import type { ToastInput } from '../core/notifications'
import type { Disposable } from '../core/types'
import { documentProvider, isQueryDocument, type BigQueryMode } from '../documents'
import { peekModelContext } from '../explorer/peek-editor'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { IndexStateStore } from '../languages/IndexCompletionService'
import type { ConnectionService } from '../services/connections'
import { isLiveConnection } from '../services/connection-availability'
import type { DocumentService } from '../services/documents'
import type { SqlFormattingService } from '../services/sql-formatting'
import type { QueryService } from '../services/queries'
import type { SettingsService } from '../settings/SettingsService'

/** Scoped Monaco command IDs registered by `SqlQuickFixService`. */
export const quickFixExpandStarConfirmCommand = 'varia.sqlQuickFix.expandStarConfirm'
export const quickFixExpandStarAdvisoryCommand = 'varia.sqlQuickFix.expandStarAdvisory'
export const quickFixQualifyColumnsCommand = 'varia.sqlQuickFix.qualifyColumns'
export const quickFixNormalizeAsCommand = 'varia.sqlQuickFix.normalizeAs'
export const quickFixFormatStatementCommand = 'varia.sqlQuickFix.formatStatement'

type QuickFixApi = Partial<Pick<VariaApi, 'languageLookup' | 'languageCancel' | 'resolveStatement' | 'formatSql'>>

interface QuickFixMonacoEditorApi {
  readonly getEditors?: typeof Monaco.editor.getEditors
  readonly getModels?: typeof Monaco.editor.getModels
  readonly registerCommand?: typeof Monaco.editor.registerCommand
  readonly EditorOption?: { readonly readOnly?: number }
}

export interface QuickFixMonaco {
  readonly languages?: Partial<Pick<typeof Monaco.languages, 'registerCodeActionProvider'>>
  readonly editor: QuickFixMonacoEditorApi
}

export type BigQueryStarQueries = Pick<QueryService, 'getSnapshot' | 'executionVersion' | 'sessionLocation' | 'sessionNamesChanged' | 'subscribe'>

const sessionEpochs = new WeakMap<object, number>()
let nextSessionEpoch = 0

/** Whether a table name without its project still means what the tab's own project and dataset make it (`implicit`). A
 * session snapshot does not certify complete defaults or temporary-table history, so any run that may have changed
 * them, a session adopted from a job, or a job still to be followed there, takes that away until the session ends.
 * While they hold, the key stays the same across runs: nothing that relied on them has to be checked again. */
export function bigQueryStarSession(queries: BigQueryStarQueries | undefined, id: string, mode: BigQueryMode) {
  const state = queries?.getSnapshot()[id], session = state?.bigQuerySession
  const version = queries?.executionVersion(id) ?? 0
  if (session && !sessionEpochs.has(session)) sessionEpochs.set(session, ++nextSessionEpoch)
  const info = session?.info
  const implicit = mode === 'fresh' && !session || !(queries?.sessionNamesChanged(id) || state?.running?.kind === 'attach' || state?.resettingBigQuery ||
    state?.jobs?.length || info && (info.defaultProject || info.defaultProjectSet || info.defaultDataset || info.tempTableCount))
  if (implicit) return { key: JSON.stringify([mode]), implicit }
  const busy = !!(state?.running || state?.resettingBigQuery || state?.jobs?.length || state?.transaction?.actionInFlight)
  return {
    key: JSON.stringify([mode, version, busy, session && sessionEpochs.get(session), queries?.sessionLocation(id)]),
    implicit
  }
}

export interface SqlQuickFixDeps {
  readonly queries?: BigQueryStarQueries
  readonly settings?: Pick<SettingsService, 'get' | 'subscribe'>
  readonly monaco: QuickFixMonaco
  readonly api: QuickFixApi
  readonly documents: Pick<DocumentService, 'get' | 'getModel'> & Partial<Pick<DocumentService, 'languageContext' | 'ownsModel' | 'subscribe' | 'activeEditors'>>
  readonly connections: Pick<ConnectionService, 'get' | 'isLive' | 'subscribe'> & Partial<Pick<ConnectionService, 'bindingRevision'>>
  readonly indexState?: IndexStateStore
  readonly notify?: (toast: ToastInput) => void
  readonly refreshIntelliSense?: (documentId: string) => Promise<unknown>
  readonly refreshShortcut?: () => string | undefined
  readonly confirmOverCap?: (info: { readonly label: string; readonly columnCount: number; readonly maxColumns: number }) => Promise<boolean>
  readonly rulerColumn?: () => number
  readonly maxExpandColumns?: number
  readonly sqlFormatting?: Pick<SqlFormattingService, 'formatRangeDetailed'>
}

interface ModelTargetContext {
  readonly dialect: ExpandStarDialect
  readonly documentId?: string
  readonly connectionId?: string
  readonly connectionKey?: string
  readonly targetId?: string
  readonly rawConnectionId?: string
  readonly defaults: ExpandStarDefaults
  readonly starSession?: ReturnType<typeof bigQueryStarSession>
  readonly indexState: ExpandStarIndexState
  readonly hasStaleUnits: boolean
}

interface PlainRange {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
}

/** Command arguments are opaque, single-use keys. A URI and version can both recur on a reopened model. */
export type ExpandStarConfirmArgs = object
interface StarEdit {
  readonly label: string
  readonly columnCount: number
  readonly maxColumns: number
  check(): Exclude<ApplyEditOutcome, 'applied'> | undefined
  apply(): ApplyEditOutcome
}

const starEdits = new WeakMap<ExpandStarConfirmArgs, StarEdit>()
export const starEditLifetimeMs = 120_000

export function starEditor(monaco: QuickFixMonaco, model: Monaco.editor.ITextModel): Monaco.editor.ICodeEditor | undefined {
  const owners = monaco.editor.getEditors?.().filter(editor => editor.getModel() === model) ?? []
  return owners.find(editor => editor.hasTextFocus?.() || editor.hasWidgetFocus?.()) ?? (owners.length === 1 ? owners[0] : undefined)
}

// Monaco's model attachment event misses a rebind while a second editor keeps the model attached.
// Share one guard per editor binding across pending lookups, commands and confirmations.
const starEditorOwners = new WeakMap<Monaco.editor.ICodeEditor, () => boolean>()
export function captureStarEditor(editor: Monaco.editor.ICodeEditor): () => boolean {
  const existing = starEditorOwners.get(editor)
  if (existing) return existing
  const current = (): boolean => starEditorOwners.get(editor) === current
  const retire = () => {
    starEditorOwners.delete(editor)
    changing?.dispose()
    closing?.dispose()
  }
  const changing = editor.onWillChangeModel?.(retire)
  const closing = editor.onDidDispose?.(retire)
  starEditorOwners.set(editor, current)
  return current
}

export function prepareStarEdit(
  monaco: QuickFixMonaco, model: Monaco.editor.ITextModel, editor: Monaco.editor.ICodeEditor | undefined,
  target: StarTarget, expected: string, expanded: ExpandStarResult, current: () => boolean
): ExpandStarConfirmArgs {
  const handle = {}
  const replacement = expanded.replacement
  if (!editor || !replacement || expanded.budgetExceeded || !current() || model.isDisposed() ||
    (expanded.status !== 'ok' && expanded.status !== 'capExceeded')) return handle
  const version = model.getVersionId(), language = model.getLanguageId(), created = Date.now()
  const { start, end } = target.span
  const first = model.getPositionAt(start), last = model.getPositionAt(end)
  const range = { startLineNumber: first.lineNumber, startColumn: first.column, endLineNumber: last.lineNumber, endColumn: last.column }
  const check = (): Exclude<ApplyEditOutcome, 'applied'> | undefined => {
    if (model.isDisposed()) return 'disposed'
    const elapsed = Date.now() - created
    if (elapsed < 0 || elapsed > starEditLifetimeMs || !current() || editor.getModel() !== model ||
      !monaco.editor.getEditors?.().includes(editor) || model.getVersionId() !== version || model.getLanguageId() !== language ||
      !expected.includes('*') || model.getValue().slice(start, end) !== expected ||
      model.getValueLength() - (end - start) + replacement.length > languageLimits.documentCharacters) return 'stale'
    if (isModelReadOnly(monaco, model)) return 'readonly'
  }
  let used = false
  starEdits.set(handle, {
    label: target.qualifier ? target.label : 'SELECT *', columnCount: expanded.columnCount, maxColumns: expanded.maxColumns,
    check,
    apply() {
      if (used) return 'stale'
      used = true
      const invalid = check()
      if (invalid) return invalid
      editor.pushUndoStop()
      const stale = check()
      if (stale) return stale
      if (!editor.executeEdits('varia.sqlQuickFix', [{ range, text: replacement, forceMoveMarkers: true }])) return 'stale'
      editor.pushUndoStop()
      return 'applied'
    }
  })
  return handle
}

function takeStarEdit(handle: ExpandStarConfirmArgs): StarEdit | undefined {
  const edit = starEdits.get(handle)
  starEdits.delete(handle)
  return edit
}

interface ExpandStarAdvisoryArgs {
  readonly message: string
  readonly documentId?: string
  readonly canRefresh: boolean
}

interface FormatFixArgs {
  readonly uri: string
  readonly version: number
  readonly range: PlainRange
}

interface FormatStatementArgs {
  readonly uri: string
  readonly version: number
  readonly line: number
  readonly column: number
}

const lookupInFlightCap = 4

/** Style overrides that qualify unqualified columns in-place (Layout OFF preserves whitespace verbatim). */
const qualifyColumnsOverrides: SqlFormatStyleOverrides = {
  qualifyColumns: 'qualify',
  qualifySingleTableExempt: false,
  autoGenAliases: 'preserve',
  qualifyDefaultSchema: 'preserve',
  identCase: 'preserve',
  whereAnchor: 'preserve',
  havingAnchor: 'preserve',
  qualifyAnchor: 'preserve'
}

/** Style overrides that normalize only `AS` aliases in-place (Layout OFF preserves whitespace and `semicolonWith` verbatim). */
const normalizeAsOverrides: SqlFormatStyleOverrides = {
  tableAliasAs: 'always',
  colAliasAs: 'always',
  joinInner: 'preserve',
  joinOuter: 'preserve',
  explicitAsc: 'preserve',
  semicolons: 'preserve',
  inequalityOp: 'preserve',
  sqlBrackets: 'preserve',
  colAliasStyle: 'preserve',
  topParens: 'preserve',
  nolockWith: 'preserve',
  tsqlSynProc: 'preserve',
  tsqlSynTran: 'preserve',
  tsqlSynExec: 'preserve',
  bqBackticks: 'preserve',
  bqTrailingComma: 'preserve',
  bqHashComments: 'preserve',
  bqStringQuotes: 'preserve',
  bqTypeAliases: 'preserve',
  normCommentSpace: false,
  commentStyle: 'preserve'
}

function lineColToOffset(text: string, lineNumber: number, column: number): number {
  let line = 1
  let i = 0
  while (line < lineNumber && i < text.length) {
    if (text.charCodeAt(i) === 10) line++
    i++
  }
  return Math.min(text.length, i + Math.max(0, column - 1))
}

function offsetToLineCol(text: string, offset: number): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length))
  let line = 1
  let lastNl = -1
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) { line++; lastNl = i }
  }
  return { line, column: clamped - lastNl }
}

/** Trims leading/trailing whitespace from a selection so selecting leading indent still matches the enclosing statement. */
function trimSelectionWhitespace(sql: string, selection: PlainRange): PlainRange {
  let startOff = lineColToOffset(sql, selection.startLineNumber, selection.startColumn)
  let endOff = lineColToOffset(sql, selection.endLineNumber, selection.endColumn)
  if (endOff < startOff) [startOff, endOff] = [endOff, startOff]
  while (startOff < endOff && /\s/.test(sql[startOff])) startOff++
  while (endOff > startOff && /\s/.test(sql[endOff - 1])) endOff--
  if (startOff === endOff) return selection
  const start = offsetToLineCol(sql, startOff)
  const end = offsetToLineCol(sql, endOff)
  return { startLineNumber: start.line, startColumn: start.column, endLineNumber: end.line, endColumn: end.column }
}

function compareLineCol(lineA: number, colA: number, lineB: number, colB: number): number {
  return lineA !== lineB ? lineA - lineB : colA - colB
}

function sameTargetContext(a: ModelTargetContext, b: ModelTargetContext): boolean {
  return a.dialect === b.dialect
    && a.documentId === b.documentId
    && a.targetId === b.targetId
    && a.rawConnectionId === b.rawConnectionId
    && a.connectionKey === b.connectionKey
    && a.starSession?.key === b.starSession?.key
    && a.defaults.database === b.defaults.database
    && a.defaults.defaultSchema === b.defaults.defaultSchema
    && a.defaults.project === b.defaults.project
    && a.defaults.dataset === b.defaults.dataset
}

function toPlainRange(range: Monaco.IRange): PlainRange {
  return {
    startLineNumber: range.startLineNumber,
    startColumn: range.startColumn,
    endLineNumber: range.endLineNumber,
    endColumn: range.endColumn
  }
}

function isRangeNonEmpty(range: PlainRange): boolean {
  return range.endLineNumber > range.startLineNumber
    || (range.endLineNumber === range.startLineNumber && range.endColumn > range.startColumn)
}

function toFormatRange(range: PlainRange): FormatSqlRange {
  return {
    startLine: range.startLineNumber,
    startColumn: range.startColumn,
    endLine: range.endLineNumber,
    endColumn: range.endColumn
  }
}

function advisoryTitle(target: StarTarget, status: ExpandStarStatus): string {
  const subject = target.qualifier ? target.label : 'SELECT *'
  switch (status) {
    case 'disconnected': return `Expand ${subject} (connect to expand)`
    case 'indexStale': return `Expand ${subject} (index stale — refresh)`
    case 'truncated': return `Expand ${subject} (column list truncated)`
    case 'capExceeded': return `Expand ${subject} (exceeds expansion limit)`
    default: return `Expand ${subject} (columns not indexed)`
  }
}

function sliceTextRange(sql: string, range: FormatSqlRange): string {
  const start = lineColToOffset(sql, range.startLine, range.startColumn)
  const end = lineColToOffset(sql, range.endLine, range.endColumn)
  return end > start ? sql.slice(start, end) : ''
}

function formatSkipMessage(
  report: {
    readonly skippedSpans: readonly { readonly kind: string; readonly reason: string }[]
    readonly conflicts: readonly { readonly rule: string; readonly message: string }[]
  },
  dialect: ExpandStarDialect,
  targetSql?: string
): string | undefined {
  const parseErr = report.skippedSpans.find(s => s.kind === 'parseError')
  if (parseErr) {
    if (dialect === 'bigquery') {
      if (targetSql && hasBigQueryPivotOperator(targetSql)) {
        return "Varia can't rewrite this statement (unsupported syntax such as PIVOT)."
      }
      const reason = parseErr.reason?.trim().replace(/\.$/, '')
      return reason
        ? `Varia can't rewrite this statement (${reason}).`
        : "Varia can't rewrite this statement (syntax error or unsupported syntax such as PIVOT)."
    }
    return 'Fix the syntax error in this batch first.'
  }
  if (report.conflicts.some(c => c.rule === 'partialStatementRange')) {
    return 'Select complete statements.'
  }
  if (report.conflicts.length > 0 && report.conflicts[0].message) {
    return report.conflicts[0].message
  }
  return undefined
}

/**
 * Computes the minimal single-range Monaco text edit transforming `originalText` into `nextText`,
 * keeping unchanged lines, bookmarks, and decorations outside the edited region intact.
 */
export function computeMinimalTextEdit(
  model: Pick<Monaco.editor.ITextModel, 'getPositionAt'>,
  originalText: string,
  nextText: string
): { readonly range: PlainRange; readonly text: string } | undefined {
  if (originalText === nextText) return undefined
  let prefix = 0
  const minLen = Math.min(originalText.length, nextText.length)
  while (prefix < minLen && originalText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++
  let origEnd = originalText.length
  let nextEnd = nextText.length
  while (origEnd > prefix && nextEnd > prefix && originalText.charCodeAt(origEnd - 1) === nextText.charCodeAt(nextEnd - 1)) {
    origEnd--
    nextEnd--
  }
  // Never split a UTF-16 surrogate pair or CRLF sequence at edit boundaries.
  if (prefix > 0) {
    const prev = originalText.charCodeAt(prefix - 1)
    if ((prev >= 0xd800 && prev <= 0xdbff)
      || (prev === 13 && (originalText.charCodeAt(prefix) === 10 || nextText.charCodeAt(prefix) === 10))) {
      prefix--
    }
  }
  while (origEnd < originalText.length && nextEnd < nextText.length) {
    const origAt = originalText.charCodeAt(origEnd)
    const nextAt = nextText.charCodeAt(nextEnd)
    const splitsLowSurrogate = (origAt >= 0xdc00 && origAt <= 0xdfff) || (nextAt >= 0xdc00 && nextAt <= 0xdfff)
    const splitsCrlf = (origAt === 10 && origEnd > 0 && originalText.charCodeAt(origEnd - 1) === 13)
      || (nextAt === 10 && nextEnd > 0 && nextText.charCodeAt(nextEnd - 1) === 13)
    if (!splitsLowSurrogate && !splitsCrlf) break
    origEnd++
    nextEnd++
  }
  const start = model.getPositionAt(prefix)
  const end = model.getPositionAt(origEnd)
  return {
    range: {
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: end.lineNumber,
      endColumn: end.column
    },
    text: nextText.slice(prefix, nextEnd)
  }
}

const STAR_SCAN_LINE_WINDOW = 200
// Omit `END` so multi-line `SELECT CASE ... END AS flag, col2, * FROM ...` keeps scanning upward to `SELECT`.
const CLAUSE_BEFORE_SELECT_RE = /^\s*(?:FROM|WHERE|GROUP|HAVING|QUALIFY|WINDOW|ORDER|LIMIT|OFFSET|FETCH|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|OUTER|ON|USING|SET|VALUES|INTO|UPDATE|DELETE|INSERT|MERGE|CREATE|ALTER|DROP|DECLARE|EXEC|EXECUTE|BEGIN|GO)\b/i
const SELECT_CLAUSE_END_LINE_RE = /^\s*(?:FROM|WHERE|GROUP|HAVING|QUALIFY|WINDOW|ORDER|LIMIT|OFFSET|FETCH|INTO|UNION|INTERSECT|EXCEPT|GO)\b/i
const SELECT_START_RE = /\bSELECT\b/i
const WILDCARD_PRECEDING_KEYWORDS = new Set(['SELECT', 'ALL', 'DISTINCT', 'PERCENT', 'TIES', 'STRUCT', 'VALUE'])
const WILDCARD_SOL_FOLLOW_KEYWORDS = new Set([
  'FROM', 'INTO', 'EXCEPT', 'REPLACE', 'WHERE', 'UNION', 'INTERSECT',
  'ORDER', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'LIMIT', 'OFFSET', 'FETCH'
])

function isWordStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 64 || c === 35 || c >= 128
}

function isWordPartCode(c: number): boolean {
  return isWordStartCode(c) || (c >= 48 && c <= 57) || c === 36
}

/**
 * Fast token-aware single-line check: returns true only when `line` contains an unquoted, uncommented `*`
 * that could plausibly be a SQL wildcard (`SELECT *`, `SELECT a, *`, `SELECT t.*`, `SELECT TOP 10 *`, or a
 * continuation-line `*`), ignoring `*` inside comments (`--`, `#`, `/* *\/`), strings, `(*)` (e.g. `COUNT(*)`),
 * and binary multiplication (`a * b`, `1 * 2`, `(a + b) * c`).
 */
export function lineMayHaveWildcardStar(line: string, dialect: ExpandStarDialect = 'sqlserver'): boolean {
  if (!line.includes('*')) return false
  const len = line.length
  type PrevKind = 'none' | 'comma' | 'dot' | 'lparen' | 'rparen' | 'selectMod' | 'top' | 'topNum' | 'topParen' | 'other'
  let prev: PrevKind = 'none'
  let i = 0

  while (i < len) {
    const ch = line.charCodeAt(i)
    if (ch <= 32) { i++; continue }

    // Line comments: `--` (both dialects) or `#` (BigQuery only; in T-SQL `#` starts a temp table).
    if (ch === 45 && i + 1 < len && line.charCodeAt(i + 1) === 45) return false
    if (dialect === 'bigquery' && ch === 35) return false

    // Block comment `/* ... */` (supports T-SQL nested comments; unclosed comment covers rest of line).
    if (ch === 47 && i + 1 < len && line.charCodeAt(i + 1) === 42) {
      i += 2
      let depth = 1
      while (i < len && depth > 0) {
        const c = line.charCodeAt(i)
        if (dialect === 'sqlserver' && c === 47 && i + 1 < len && line.charCodeAt(i + 1) === 42) {
          depth++
          i += 2
        } else if (c === 42 && i + 1 < len && line.charCodeAt(i + 1) === 47) {
          depth--
          i += 2
        } else {
          i++
        }
      }
      if (depth > 0) return false
      continue
    }

    // Single-quoted string literal `'...'`
    if (ch === 39) {
      i++
      while (i < len) {
        const c = line.charCodeAt(i)
        if (dialect === 'bigquery' && c === 92 && i + 1 < len) { i += 2; continue }
        if (c === 39) {
          i++
          if (i < len && line.charCodeAt(i) === 39) { i++; continue }
          break
        }
        i++
      }
      prev = 'other'
      continue
    }

    // Double-quoted identifier (T-SQL) or string literal (BigQuery) `"..."`
    if (ch === 34) {
      i++
      while (i < len) {
        const c = line.charCodeAt(i)
        if (dialect === 'bigquery' && c === 92 && i + 1 < len) { i += 2; continue }
        if (c === 34) {
          i++
          if (dialect === 'sqlserver' && i < len && line.charCodeAt(i) === 34) { i++; continue }
          break
        }
        i++
      }
      prev = 'other'
      continue
    }

    // T-SQL bracketed identifier `[...]`
    if (dialect === 'sqlserver' && ch === 91) {
      i++
      while (i < len) {
        if (line.charCodeAt(i) === 93) {
          i++
          if (i < len && line.charCodeAt(i) === 93) { i++; continue }
          break
        }
        i++
      }
      prev = 'other'
      continue
    }

    // BigQuery backticked identifier `` `...` ``
    if (dialect === 'bigquery' && ch === 96) {
      i++
      while (i < len) {
        const c = line.charCodeAt(i)
        if (c === 92 && i + 1 < len) { i += 2; continue }
        if (c === 96) { i++; break }
        i++
      }
      prev = 'other'
      continue
    }

    // Closing delimiter `*/` from a block comment opened on an earlier line: reset context so a following `*` is checked cleanly.
    if (ch === 42 && i + 1 < len && line.charCodeAt(i + 1) === 47) {
      i += 2
      prev = 'none'
      continue
    }

    if (ch === 42) { // '*'
      // Skip whitespace and inline block comments to peek at the next token.
      let j = i + 1
      while (j < len) {
        const c = line.charCodeAt(j)
        if (c <= 32) { j++; continue }
        if (c === 47 && j + 1 < len && line.charCodeAt(j + 1) === 42) {
          j += 2
          let d = 1
          while (j < len && d > 0) {
            if (line.charCodeAt(j) === 42 && j + 1 < len && line.charCodeAt(j + 1) === 47) { d--; j += 2 }
            else j++
          }
          continue
        }
        break
      }

      // `(*)` (e.g. `COUNT(*)`, `COUNT( * )`) is never an expandable wildcard.
      if (prev === 'lparen' && j < len && line.charCodeAt(j) === 41) {
        prev = 'other'
        i++
        continue
      }

      if (prev === 'selectMod' || prev === 'comma' || prev === 'dot' || prev === 'topNum' || prev === 'topParen') {
        return true
      }

      // Leading `*` on a continuation line (`SELECT\n  *\nFROM t`): allow only if followed by EOL, comment, `,`, `;`, `)`, `|>`, or clause keyword.
      if (prev === 'none') {
        if (j >= len) return true
        const nextCh = line.charCodeAt(j)
        if (nextCh === 44 || nextCh === 59 || nextCh === 41 // , ; )
          || (nextCh === 45 && j + 1 < len && line.charCodeAt(j + 1) === 45) // --
          || (dialect === 'bigquery' && nextCh === 35) // #
          || (dialect === 'bigquery' && nextCh === 124 && j + 1 < len && line.charCodeAt(j + 1) === 62)) { // |>
          return true
        }
        if (isWordStartCode(nextCh)) {
          let wEnd = j + 1
          while (wEnd < len && isWordPartCode(line.charCodeAt(wEnd))) wEnd++
          if (WILDCARD_SOL_FOLLOW_KEYWORDS.has(line.slice(j, wEnd).toUpperCase())) return true
        }
      }

      prev = 'other'
      i++
      continue
    }

    if (ch === 44) { prev = 'comma'; i++; continue } // ,
    if (ch === 46) { prev = 'dot'; i++; continue } // .
    if (ch === 41) { prev = 'rparen'; i++; continue } // )
    if (ch === 40) { // (
      if (prev === 'top') {
        let depth = 1
        let k = i + 1
        while (k < len && depth > 0) {
          const c = line.charCodeAt(k)
          if (c === 40) depth++
          else if (c === 41) depth--
          k++
        }
        if (depth === 0) {
          prev = 'topParen'
          i = k
          continue
        }
      }
      prev = 'lparen'
      i++
      continue
    }

    if (ch >= 48 && ch <= 57) {
      let k = i + 1
      while (k < len) {
        const c = line.charCodeAt(k)
        if ((c >= 48 && c <= 57) || c === 46) k++
        else break
      }
      prev = prev === 'top' ? 'topNum' : 'other'
      i = k
      continue
    }

    if (isWordStartCode(ch)) {
      let k = i + 1
      while (k < len && isWordPartCode(line.charCodeAt(k))) k++
      if (ch === 64 || ch === 35) {
        prev = 'other'
      } else {
        const upper = line.slice(i, k).toUpperCase()
        if (dialect === 'sqlserver' && upper === 'TOP') prev = 'top'
        else if (WILDCARD_PRECEDING_KEYWORDS.has(upper)) prev = 'selectMod'
        else prev = 'other'
      }
      i = k
      continue
    }

    prev = 'other'
    i++
  }

  return false
}

/**
 * Fast local pre-check for `Auto` lightbulb polling: inspects only the caret's line(s) and immediate
 * enclosing `SELECT` list window via `model.getLineContent` using a token-aware wildcard check, avoiding
 * whole-document `getValue()` and lexing unless the caret is near an expandable `*`.
 */
function caretRegionMayHaveStar(model: Monaco.editor.ITextModel, range: Monaco.IRange, dialect: ExpandStarDialect): boolean {
  if (typeof model.getLineContent !== 'function' || typeof model.getLineCount !== 'function') return true
  const lineCount = model.getLineCount()
  if (lineCount <= 0) return false
  const startLine = Math.max(1, Math.min(range.startLineNumber, lineCount))
  const endLine = Math.max(startLine, Math.min(range.endLineNumber, lineCount))

  for (let line = startLine; line <= endLine; line++) {
    if (lineMayHaveWildcardStar(model.getLineContent(line), dialect)) return true
  }

  // If the caret is inside a multi-line SELECT list (between SELECT above and FROM below), check those lines too.
  let foundSelectAbove = SELECT_START_RE.test(model.getLineContent(startLine))
  if (!foundSelectAbove) {
    const minLine = Math.max(1, startLine - STAR_SCAN_LINE_WINDOW)
    for (let line = startLine - 1; line >= minLine; line--) {
      const content = model.getLineContent(line)
      if (lineMayHaveWildcardStar(content, dialect)) return true
      if (SELECT_START_RE.test(content)) { foundSelectAbove = true; break }
      if (content.includes(';') || CLAUSE_BEFORE_SELECT_RE.test(content)) break
    }
  }
  if (!foundSelectAbove) return false

  const maxLine = Math.min(lineCount, endLine + STAR_SCAN_LINE_WINDOW)
  for (let line = endLine + 1; line <= maxLine; line++) {
    const content = model.getLineContent(line)
    if (lineMayHaveWildcardStar(content, dialect)) return true
    if (content.includes(';') || SELECT_CLAUSE_END_LINE_RE.test(content)) break
  }
  return false
}

export type ApplyEditOutcome = 'applied' | 'stale' | 'readonly' | 'disposed'

/** Returns true when `model` is a read-only Peek model or currently shown in a read-only Monaco editor. */
export function isModelReadOnly(monaco: QuickFixMonaco, model: Monaco.editor.ITextModel): boolean {
  const peek = peekModelContext(model)
  if (peek && !peek.editable) return true
  const editors = monaco.editor.getEditors?.() ?? []
  const readOnlyOpt = monaco.editor.EditorOption?.readOnly
  for (const editor of editors) {
    if (editor.getModel?.() !== model) continue
    if (typeof readOnlyOpt === 'number' && typeof editor.getOption === 'function') {
      if (editor.getOption(readOnlyOpt as never)) return true
    } else if (typeof editor.getRawOptions === 'function' && editor.getRawOptions().readOnly) {
      return true
    }
  }
  return false
}

/**
 * Applies `edit` as a single undo stop after verifying the model is still alive, writable,
 * and still at `expectedVersion` (preventing concurrent edits from being clobbered after an async RPC).
 */
export function applySingleUndoEdit(
  monaco: QuickFixMonaco,
  model: Monaco.editor.ITextModel,
  expectedVersion: number,
  edit: { readonly range: PlainRange; readonly text: string }
): ApplyEditOutcome {
  if (model.isDisposed()) return 'disposed'
  if (isModelReadOnly(monaco, model)) return 'readonly'
  if (model.getVersionId() !== expectedVersion) return 'stale'

  const editors = monaco.editor.getEditors?.() ?? []
  const activeEditor = editors.find(editor => editor.getModel?.() === model && (editor.hasTextFocus?.() || editor.hasWidgetFocus?.()))
    ?? editors.find(editor => editor.getModel?.() === model)

  if (activeEditor && typeof activeEditor.executeEdits === 'function') {
    activeEditor.pushUndoStop?.()
    activeEditor.executeEdits('varia.sqlQuickFix', [{ range: edit.range, text: edit.text, forceMoveMarkers: true }])
    activeEditor.pushUndoStop?.()
    return 'applied'
  }

  model.pushStackElement?.()
  model.pushEditOperations([], [{ range: edit.range, text: edit.text, forceMoveMarkers: true }], () => null)
  model.pushStackElement?.()
  return 'applied'
}

/**
 * Registers Monaco's Lightbulb Quick Fix `CodeActionProvider` for both SQL Server (`sql`) and
 * BigQuery (`googlesql`) editors:
 * 1. `Expand SELECT *` / `Expand t.*` (backed by Varia's cached `language.lookup` index via `expand-star.ts`)
 * 2. `Qualify Unqualified Columns` (`language.formatSql` with `qualifyColumns: 'qualify'`)
 * 3. `Normalize AS Aliases` (`language.formatSql` normalizing `tableAliasAs` & `colAliasAs`)
 * 4. `Format Statement at Caret` (`language.resolveStatement` + range `language.formatSql` preserving base indent)
 */
export class SqlQuickFixService implements Disposable {
  private readonly disposables: Disposable[] = []
  private readonly modelDisposables = new Map<string, Disposable>()
  private readonly lookupCaches = new Map<string, LookupCache>()
  private readonly starBindings = new Map<Monaco.editor.ITextModel, ModelTargetContext>()
  private readonly advisoryGuards = new WeakMap<ExpandStarAdvisoryArgs, () => boolean>()
  private readonly indexSignatures = new Map<string, string>()
  private readonly knownModels = new Map<string, Monaco.editor.ITextModel>()
  private readonly starCache = new WeakMap<Monaco.editor.ITextModel, {
    readonly version: number
    readonly dialect: ExpandStarDialect
    readonly stars: readonly StarTarget[]
  }>()
  private lookupInFlight = 0
  private disposed = false

  constructor(private readonly deps: SqlQuickFixDeps) {
    const provider: Monaco.languages.CodeActionProvider = {
      provideCodeActions: (model, range, context, token) => this.provideCodeActions(model, range, context, token)
    }
    const metadata: Monaco.languages.CodeActionProviderMetadata = {
      providedCodeActionKinds: ['quickfix', 'refactor.rewrite']
    }
    if (deps.monaco.languages?.registerCodeActionProvider) {
      this.disposables.push(
        deps.monaco.languages.registerCodeActionProvider('sql', provider, metadata),
        deps.monaco.languages.registerCodeActionProvider(googleSqlLanguageId, provider, metadata)
      )
    }

    if (deps.monaco.editor.registerCommand) {
      this.disposables.push(
        deps.monaco.editor.registerCommand(quickFixExpandStarConfirmCommand, (_accessor: unknown, args?: unknown) => {
          if (args && typeof args === 'object') void this.runExpandStarConfirm(args as ExpandStarConfirmArgs)
        }),
        deps.monaco.editor.registerCommand(quickFixExpandStarAdvisoryCommand, (_accessor: unknown, args?: unknown) => {
          if (args && typeof args === 'object') this.runExpandStarAdvisory(args as ExpandStarAdvisoryArgs)
        }),
        deps.monaco.editor.registerCommand(quickFixQualifyColumnsCommand, (_accessor: unknown, args?: unknown) => {
          if (args && typeof args === 'object') void this.runQualifyColumns(args as FormatFixArgs)
        }),
        deps.monaco.editor.registerCommand(quickFixNormalizeAsCommand, (_accessor: unknown, args?: unknown) => {
          if (args && typeof args === 'object') void this.runNormalizeAs(args as FormatFixArgs)
        }),
        deps.monaco.editor.registerCommand(quickFixFormatStatementCommand, (_accessor: unknown, args?: unknown) => {
          if (args && typeof args === 'object') void this.runFormatStatement(args as FormatStatementArgs)
        })
      )
    }

    this.disposables.push({ dispose: deps.connections.subscribe(() => { this.pruneLookupCaches(); this.invalidateBindings() }) })
    if (deps.documents.subscribe) this.disposables.push({ dispose: deps.documents.subscribe(() => this.invalidateBindings()) })
    if (deps.queries) this.disposables.push({ dispose: deps.queries.subscribe(() => this.invalidateBindings()) })
    if (deps.settings) this.disposables.push({ dispose: deps.settings.subscribe(() => this.invalidateBindings()) })
    if (deps.indexState) {
      this.syncIndexState()
      this.disposables.push({ dispose: deps.indexState.subscribe(() => this.syncIndexState()) })
    }
  }

  /** Clears cached `language.lookup` answers for `connectionId` when the backend invalidates or attaches tiers. */
  clearConnectionCache(connectionId: string): void {
    for (const [model, binding] of this.starBindings) if (binding.connectionId === connectionId) this.starBindings.delete(model)
    const prefix = `${connectionId}:`
    for (const [key, cache] of this.lookupCaches) {
      if (key.startsWith(prefix)) cache.clear()
    }
  }

  /** Computes code actions for `model` at `range` (public for direct unit testing). */
  async provideCodeActions(
    model: Monaco.editor.ITextModel,
    range: Monaco.IRange,
    context: Monaco.languages.CodeActionContext,
    token: Monaco.CancellationToken
  ): Promise<Monaco.languages.CodeActionList> {
    const empty: Monaco.languages.CodeActionList = { actions: [], dispose: () => {} }
    if (this.disposed || token.isCancellationRequested || model.isDisposed()) return empty
    if (isModelReadOnly(this.deps.monaco, model)) return empty
    const valueLength = model.getValueLength()
    if (valueLength === 0 || valueLength > maxScriptCharacters) return empty

    const targetCtx = this.resolveModelContext(model)
    if (!targetCtx) return empty

    // Monaco CodeActionTriggerType: Invoke = 1, Auto = 2.
    // On Auto polling (background caret move), NEVER return Qualify/Normalize/FormatStatement and skip whole-document
    // lexing entirely unless the caret's immediate region contains a `*`.
    const isAutoTrigger = context?.trigger === 2
    const canScanStars = valueLength <= languageLimits.documentCharacters
    if (isAutoTrigger) {
      if (!canScanStars || !caretRegionMayHaveStar(model, range, targetCtx.dialect)) return empty
    }

    const version = model.getVersionId()
    const actions: Monaco.languages.CodeAction[] = []

    // 1. Expand SELECT * / Expand t.* (only within languageLimits.documentCharacters)
    let checkedEmptyText = false
    if (canScanStars) {
      const startOffset = model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn })
      const endOffset = model.getOffsetAt({ lineNumber: range.endLineNumber, column: range.endColumn })
      const cachedStars = this.starCache.get(model)
      let starTarget: StarTarget | undefined
      if (cachedStars && cachedStars.version === version && cachedStars.dialect === targetCtx.dialect) {
        // Cached version: skip `model.getValue()` completely when there are no stars or the caret is outside every star clause.
        const lo = Math.min(startOffset, endOffset)
        const hi = Math.max(startOffset, endOffset)
        const mayMatchCached = cachedStars.stars.some(s =>
          (lo <= s.span.end && hi >= s.span.start)
          || (lo >= s.selectClauseSpan.start && hi <= s.selectClauseSpan.end)
          || (lo >= s.blockSpan.start && hi <= s.blockSpan.end
            && range.startLineNumber === range.endLineNumber
            && (model.getPositionAt(s.span.start).lineNumber === range.startLineNumber
              || model.getPositionAt(s.span.end).lineNumber === range.startLineNumber))
        )
        if (mayMatchCached) {
          const text = model.getValue()
          checkedEmptyText = true
          if (!text.trim()) return empty
          this.trackModel(model)
          starTarget = matchStarAtRange(text, cachedStars.stars, startOffset, endOffset)
        }
      } else {
        const text = model.getValue()
        checkedEmptyText = true
        if (!text.trim()) return empty
        this.trackModel(model)
        const stars = this.starsForModel(model, text, version, targetCtx.dialect)
        starTarget = matchStarAtRange(text, stars, startOffset, endOffset)
      }
      if (starTarget && !(isAutoTrigger && starTarget.inExists)) {
        const expected = model.getValue().slice(starTarget.span.start, starTarget.span.end)
        const editor = starEditor(this.deps.monaco, model)
        const current = this.captureBinding(model, targetCtx, editor)
        const lookup = targetCtx.connectionId && targetCtx.connectionKey && this.deps.api.languageLookup
          ? this.lookupFor(targetCtx.connectionId, targetCtx.connectionKey, token)
          : undefined
        const maxReplacementCharacters = Math.max(
          0,
          languageLimits.documentCharacters - (valueLength - (starTarget.span.end - starTarget.span.start))
        )
        const expanded = await expandStarTarget(starTarget, {
          dialect: targetCtx.dialect,
          defaults: targetCtx.starSession?.implicit === false ? {} : targetCtx.defaults,
          lookup: lookup && (requests => current() && !isModelReadOnly(this.deps.monaco, model)
            ? lookup(requests) : Promise.resolve(undefined)),
          indexState: targetCtx.indexState,
          maxColumns: this.deps.maxExpandColumns ?? DEFAULT_EXPAND_STAR_CAP,
          maxReplacementCharacters
        })
        if (this.disposed || token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version) {
          return empty
        }
        if (isModelReadOnly(this.deps.monaco, model)) return empty
        if (!current()) return empty

        const starDiagnostics = context?.markers?.filter(m =>
          m.code === 'select-star-wide' || (typeof m.code === 'object' && m.code !== null && m.code.value === 'select-star-wide')
        )

        if ((expanded.status === 'ok' || expanded.status === 'capExceeded') &&
          expanded.replacement && !expanded.budgetExceeded && expanded.replacement.length <= maxReplacementCharacters) {
          const label = starTarget.qualifier ? starTarget.label : 'SELECT *'
          const confirm = expanded.status === 'capExceeded'
          const title = confirm ? `Expand ${label} (${expanded.columnCount} columns — confirm)` : `Expand ${label}`
          const args = prepareStarEdit(this.deps.monaco, model, editor, starTarget, expected, expanded, current)
          actions.push({
            title,
            kind: 'quickfix',
            ...!confirm && !starTarget.inExists ? { isPreferred: true } : {},
            ...starDiagnostics?.length ? { diagnostics: starDiagnostics } : {},
            command: { id: quickFixExpandStarConfirmCommand, title, arguments: [args] }
          })
        } else if (
          expanded.status === 'capExceeded'
          || expanded.status === 'disconnected'
          || expanded.status === 'indexStale'
          || expanded.status === 'indexUnavailable'
          || expanded.status === 'truncated'
          || expanded.status === 'unresolvedSource'
        ) {
          const canRefresh = !!targetCtx.connectionId
            && expanded.canRefresh !== false
            && expanded.status !== 'disconnected'
            && expanded.status !== 'truncated'
            && expanded.status !== 'capExceeded'
          const advisoryStatus: ExpandStarStatus = expanded.status === 'unresolvedSource' && canRefresh && targetCtx.hasStaleUnits
            ? 'indexStale'
            : expanded.status
          const title = advisoryTitle(starTarget, advisoryStatus)
          const baseMessage = expanded.message ?? 'Cannot expand SELECT * right now.'
          const message = advisoryStatus === 'indexStale' && expanded.status !== 'indexStale'
            ? `${baseMessage} Some index units on this connection are stale.`
            : baseMessage
          const args: ExpandStarAdvisoryArgs = {
            message,
            documentId: targetCtx.documentId,
            canRefresh
          }
          this.advisoryGuards.set(args, current)
          actions.push({
            title,
            kind: 'quickfix',
            command: { id: quickFixExpandStarAdvisoryCommand, title, arguments: [args] }
          })
        }
      }
    }

    if (isAutoTrigger) return { actions, dispose: () => {} }

    if (!checkedEmptyText) {
      if (!model.getValue().trim()) return empty
      this.trackModel(model)
    }

    const plainRange = toPlainRange(range)
    const uri = model.uri.toString()
    const hasIndexedConnection = !!targetCtx.connectionId && targetCtx.indexState !== 'none' && targetCtx.indexState !== 'disconnected'

    // 2. Qualify Unqualified Columns (only when connected with an indexed catalog, Invoke only)
    if (this.deps.api.formatSql && hasIndexedConnection) {
      const title = 'Qualify Unqualified Columns'
      const args: FormatFixArgs = { uri, version, range: plainRange }
      actions.push({
        title,
        kind: 'refactor.rewrite',
        command: { id: quickFixQualifyColumnsCommand, title, arguments: [args] }
      })
    }

    // 3. Normalize AS Aliases (Invoke only)
    if (this.deps.api.formatSql) {
      const normalizeTitle = 'Normalize AS Aliases'
      const args: FormatFixArgs = { uri, version, range: plainRange }
      actions.push({
        title: normalizeTitle,
        kind: 'refactor.rewrite',
        command: { id: quickFixNormalizeAsCommand, title: normalizeTitle, arguments: [args] }
      })
    }

    // 4. Format Statement at Caret (Invoke only; works up to maxScriptCharacters = 1,000,000)
    if (this.deps.api.resolveStatement && (this.deps.sqlFormatting || this.deps.api.formatSql)) {
      const title = 'Format Statement at Caret'
      const args: FormatStatementArgs = { uri, version, line: range.startLineNumber, column: range.startColumn }
      actions.push({
        title,
        kind: 'refactor.rewrite',
        command: { id: quickFixFormatStatementCommand, title, arguments: [args] }
      })
    }

    return { actions, dispose: () => {} }
  }

  /** Direct and confirmed commands take the same single-use, owner-side edit. */
  async runExpandStarConfirm(args: ExpandStarConfirmArgs): Promise<ApplyEditOutcome | 'cancelled'> {
    if (this.disposed) return 'disposed'
    const edit = takeStarEdit(args)
    if (!edit) return 'stale'
    const invalid = edit.check()
    if (invalid) return invalid
    const apply = () => {
      if (this.disposed) return 'disposed'
      const outcome = edit.apply()
      if (outcome === 'stale') this.notifyInfo('Skipped Expand SELECT * because the query or its context changed.')
      else if (outcome === 'readonly') this.notifyInfo('Skipped Expand SELECT * because the editor is read-only.')
      return outcome
    }
    const { label, columnCount, maxColumns } = edit
    if (columnCount <= maxColumns) return apply()
    if (this.deps.confirmOverCap) {
      const approved = await this.deps.confirmOverCap({ label, columnCount, maxColumns }).catch(() => false)
      return approved ? apply() : 'cancelled'
    }
    this.deps.notify?.({
      severity: 'warning',
      key: 'sqlQuickFix.expandStarCap',
      message: `Expanding ${label} will insert ${columnCount} columns (above the ${maxColumns}-column limit).`,
      actions: [{ label: `Expand all ${columnCount} columns`, run: () => { apply() } }]
    })
    return 'cancelled'
  }

  /** Surfaces an advisory notification for disconnected / stale / unindexed `Expand SELECT *`. */
  runExpandStarAdvisory(args: ExpandStarAdvisoryArgs): void {
    const current = this.advisoryGuards.get(args)
    this.advisoryGuards.delete(args)
    if (this.disposed || !current?.()) return
    const refreshTitle = commandDescriptor('edit.refreshIntelliSense').title
    const shortcut = this.deps.refreshShortcut?.()
    const buttonLabel = shortcut ? `${refreshTitle} (${shortcut})` : refreshTitle
    const actions = args.canRefresh && args.documentId && this.deps.refreshIntelliSense
      ? [{
        label: buttonLabel,
        run: () => { if (current()) void this.deps.refreshIntelliSense?.(args.documentId!).catch(() => {}) }
      }]
      : undefined
    this.deps.notify?.({
      severity: 'info',
      key: 'sqlQuickFix.expandStarAdvisory',
      message: args.message,
      ...actions ? { actions } : {}
    })
  }

  /** Runs `Qualify Unqualified Columns` via `language.formatSql` (public for direct unit testing). */
  async runQualifyColumns(args: FormatFixArgs): Promise<ApplyEditOutcome | 'unchanged' | 'error'> {
    if (this.disposed || !this.deps.api.formatSql) return 'error'
    const model = this.findModel(args.uri)
    if (!model || model.isDisposed()) return 'disposed'
    if (isModelReadOnly(this.deps.monaco, model)) return 'readonly'
    if (model.getVersionId() !== args.version) return 'stale'

    const targetCtx = this.resolveModelContext(model)
    if (!targetCtx) return 'error'

    const sql = model.getValue()
    const targetRange = await this.resolveTargetFormatRange(sql, targetCtx, args.range)
    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Qualify Unqualified Columns because the query changed.')
      return 'stale'
    }
    if (targetRange.kind === 'noStatement') {
      this.notifyInfo(targetRange.message)
      return 'unchanged'
    }

    const editorOpts = this.editorIndentOptions(model)
    const activeDatabase = targetCtx.defaults.database ?? targetCtx.defaults.dataset
    const response = await this.deps.api.formatSql({
      sql,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      ...activeDatabase ? { database: activeDatabase } : {},
      range: targetRange.range,
      enabledClasses: { layout: false, casing: false, normalize: false, rewrite: true },
      options: qualifyColumnsOverrides,
      behavior: { insertFinalNewline: false, trimTrailingWhitespace: false },
      ...editorOpts
    }).catch(() => undefined)

    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Qualify Unqualified Columns because the query changed.')
      return 'stale'
    }
    if (!response || !response.ok) {
      this.notifyWarning(response && !response.ok ? response.error : 'Could not qualify columns.')
      return 'error'
    }
    if (response.value.aborted) {
      this.notifyWarning(response.value.abortReason || 'Could not qualify columns.')
      return 'error'
    }
    if (response.value.report.changedTokensByClass.rewrite <= 0 || !response.value.changed) {
      const skipMsg = formatSkipMessage(response.value.report, targetCtx.dialect, sliceTextRange(sql, targetRange.range))
      if (skipMsg) {
        this.notifyInfo(skipMsg)
        return 'unchanged'
      }
      const needsMetadata = response.value.report.inactiveRules.some(r => r.rule === 'qualifyColumns' && r.reason === 'requiresMetadata')
      const ambiguous = response.value.report.ambiguousColumns
      this.notifyInfo(needsMetadata
        ? 'Qualify Unqualified Columns requires a connected server with an indexed catalog.'
        : ambiguous.length > 0
          ? `Could not unambiguously qualify: ${ambiguous.slice(0, 5).join(', ')}.`
          : 'No unqualified columns to qualify.')
      return 'unchanged'
    }

    const edit = computeMinimalTextEdit(model, sql, response.value.formattedSql)
    if (!edit) return 'unchanged'
    return applySingleUndoEdit(this.deps.monaco, model, args.version, edit)
  }

  /** Runs `Normalize AS Aliases` via `language.formatSql` (public for direct unit testing). */
  async runNormalizeAs(args: FormatFixArgs): Promise<ApplyEditOutcome | 'unchanged' | 'error'> {
    if (this.disposed || !this.deps.api.formatSql) return 'error'
    const model = this.findModel(args.uri)
    if (!model || model.isDisposed()) return 'disposed'
    if (isModelReadOnly(this.deps.monaco, model)) return 'readonly'
    if (model.getVersionId() !== args.version) return 'stale'

    const targetCtx = this.resolveModelContext(model)
    if (!targetCtx) return 'error'

    const sql = model.getValue()
    const targetRange = await this.resolveTargetFormatRange(sql, targetCtx, args.range)
    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Normalize AS Aliases because the query changed.')
      return 'stale'
    }
    if (targetRange.kind === 'noStatement') {
      this.notifyInfo(targetRange.message)
      return 'unchanged'
    }

    const editorOpts = this.editorIndentOptions(model)
    const response = await this.deps.api.formatSql({
      sql,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      range: targetRange.range,
      enabledClasses: { layout: false, casing: false, normalize: true, rewrite: false },
      options: normalizeAsOverrides,
      behavior: { insertFinalNewline: false, trimTrailingWhitespace: false },
      ...editorOpts
    }).catch(() => undefined)

    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Normalize AS Aliases because the query changed.')
      return 'stale'
    }
    if (!response || !response.ok) {
      this.notifyWarning(response && !response.ok ? response.error : 'Could not normalize AS aliases.')
      return 'error'
    }
    if (response.value.aborted) {
      this.notifyWarning(response.value.abortReason || 'Could not normalize AS aliases.')
      return 'error'
    }
    if (response.value.report.changedTokensByClass.normalize <= 0 || !response.value.changed) {
      const skipMsg = formatSkipMessage(response.value.report, targetCtx.dialect, sliceTextRange(sql, targetRange.range))
      this.notifyInfo(skipMsg ?? 'AS aliases are already normalized.')
      return 'unchanged'
    }

    const edit = computeMinimalTextEdit(model, sql, response.value.formattedSql)
    if (!edit) return 'unchanged'
    return applySingleUndoEdit(this.deps.monaco, model, args.version, edit)
  }

  /** Runs `Format Statement at Caret` via `language.resolveStatement` + `SqlFormattingService` (or direct range `language.formatSql` fallback). */
  async runFormatStatement(args: FormatStatementArgs): Promise<ApplyEditOutcome | 'unchanged' | 'cancelled' | 'error'> {
    if (this.disposed || !this.deps.api.resolveStatement || (!this.deps.sqlFormatting && !this.deps.api.formatSql)) return 'error'
    const model = this.findModel(args.uri)
    if (!model || model.isDisposed()) return 'disposed'
    if (isModelReadOnly(this.deps.monaco, model)) return 'readonly'
    if (model.getVersionId() !== args.version) return 'stale'

    const targetCtx = this.resolveModelContext(model)
    if (!targetCtx) return 'error'

    const sql = model.getValue()
    const resolved = await this.deps.api.resolveStatement({
      sql,
      line: args.line,
      column: args.column,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      includeBatchSetPreamble: false,
      mode: 'format'
    }).catch(() => undefined)

    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Format Statement at Caret because the query changed.')
      return 'stale'
    }
    if (!resolved || !resolved.ok) {
      this.notifyWarning(resolved && !resolved.ok ? resolved.error : 'Could not resolve the statement at caret.')
      return 'error'
    }
    if (!resolved.value.found || !resolved.value.primaryRange || resolved.value.fallbackToBatch) {
      this.notifyInfo(resolved.value.notes.join(' ').trim() || 'No statement at the caret.')
      return 'unchanged'
    }

    const r = resolved.value.primaryRange
    const activeDatabase = targetCtx.defaults.database ?? targetCtx.defaults.dataset

    if (this.deps.sqlFormatting) {
      const editor = this.findEditorForModel(model)
      const doc = targetCtx.documentId ? this.deps.documents.get(targetCtx.documentId) : undefined
      const outcome = await this.deps.sqlFormatting.formatRangeDetailed(
        editor,
        model,
        doc,
        { startLineNumber: r.startLine, startColumn: r.startColumn, endLineNumber: r.endLine, endColumn: r.endColumn },
        {
          sourceLabel: 'varia.sqlQuickFix.formatStatement',
          overrideConnectionId: targetCtx.connectionId ?? null,
          overrideDatabase: activeDatabase ?? null
        }
      )
      if (outcome.status === 'applied') return 'applied'
      if (outcome.status === 'unchanged' || outcome.status === 'lint') return 'unchanged'
      if (outcome.status === 'cancelled') return 'cancelled'
      if (outcome.status === 'stale') {
        if (this.disposed || model.isDisposed()) return 'disposed'
        this.notifyInfo('Skipped Format Statement at Caret because the query changed.')
        return 'stale'
      }
      return 'error'
    }

    const range: FormatSqlRange = {
      startLine: r.startLine,
      startColumn: r.startColumn,
      endLine: r.endLine,
      endColumn: r.endColumn
    }
    const editorOpts = this.editorIndentOptions(model)
    const formatted = await this.deps.api.formatSql!({
      sql,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      ...activeDatabase ? { database: activeDatabase } : {},
      range,
      ...editorOpts
    }).catch(() => undefined)

    if (this.disposed || model.isDisposed()) return 'disposed'
    if (model.getVersionId() !== args.version) {
      this.notifyInfo('Skipped Format Statement at Caret because the query changed.')
      return 'stale'
    }
    if (!formatted || !formatted.ok) {
      this.notifyWarning(formatted && !formatted.ok ? formatted.error : 'Could not format the statement at caret.')
      return 'error'
    }
    if (formatted.value.aborted) {
      this.notifyWarning(formatted.value.abortReason || 'Could not format the statement at caret.')
      return 'error'
    }
    if (!formatted.value.changed) {
      const skipMsg = formatSkipMessage(formatted.value.report, targetCtx.dialect, sliceTextRange(sql, range))
      this.notifyInfo(skipMsg ?? 'Statement at caret is already formatted.')
      return 'unchanged'
    }

    const edit = computeMinimalTextEdit(model, sql, formatted.value.formattedSql)
    if (!edit) return 'unchanged'
    return applySingleUndoEdit(this.deps.monaco, model, args.version, edit)
  }

  private async resolveTargetFormatRange(
    sql: string,
    targetCtx: ModelTargetContext,
    selection: PlainRange
  ): Promise<{ readonly kind: 'range'; readonly range: FormatSqlRange } | { readonly kind: 'noStatement'; readonly message: string }> {
    const nonEmpty = isRangeNonEmpty(selection)
    if (!this.deps.api.resolveStatement) {
      return nonEmpty
        ? { kind: 'range', range: toFormatRange(selection) }
        : { kind: 'noStatement', message: 'No statement at the caret.' }
    }
    const trimmed = nonEmpty ? trimSelectionWhitespace(sql, selection) : selection
    const startResolved = await this.deps.api.resolveStatement({
      sql,
      line: trimmed.startLineNumber,
      column: trimmed.startColumn,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      includeBatchSetPreamble: false,
      mode: 'format'
    }).catch(() => undefined)
    if (!startResolved?.ok || !startResolved.value.found || !startResolved.value.primaryRange) {
      if (nonEmpty) {
        const startNote = startResolved?.ok ? startResolved.value.notes.join(' ') : ''
        if (/syntax error/i.test(startNote)) {
          return {
            kind: 'noStatement',
            message: targetCtx.dialect === 'bigquery' ? 'Fix the syntax error in this statement first.' : 'Fix the syntax error in this batch first.'
          }
        }
        return { kind: 'range', range: toFormatRange(selection) }
      }
      const note = startResolved?.ok ? startResolved.value.notes.join(' ') : ''
      return { kind: 'noStatement', message: note || 'No statement at the caret.' }
    }
    const r = startResolved.value.primaryRange
    const primary: FormatSqlRange = { startLine: r.startLine, startColumn: r.startColumn, endLine: r.endLine, endColumn: r.endColumn }
    if (!nonEmpty) return { kind: 'range', range: primary }
    // Expand sub-statement selections (even with leading/trailing whitespace) to the enclosing statement.
    const startsInside = compareLineCol(primary.startLine, primary.startColumn, trimmed.startLineNumber, trimmed.startColumn) <= 0
    const endsInside = compareLineCol(trimmed.endLineNumber, trimmed.endColumn, primary.endLine, primary.endColumn) <= 0
    if (startsInside && endsInside) return { kind: 'range', range: primary }

    // Cross-statement or partial multi-statement selection: resolve the selection end too and widen to covering statements.
    const endLine = trimmed.endLineNumber
    const endCol = Math.max(1, trimmed.endColumn - 1)
    const endResolved = await this.deps.api.resolveStatement({
      sql,
      line: endLine,
      column: endCol,
      dialect: targetCtx.dialect,
      ...targetCtx.connectionId ? { connectionId: targetCtx.connectionId } : {},
      includeBatchSetPreamble: false,
      mode: 'format'
    }).catch(() => undefined)
    if (endResolved?.ok && endResolved.value.found && endResolved.value.primaryRange) {
      const er = endResolved.value.primaryRange
      if (compareLineCol(primary.startLine, primary.startColumn, er.endLine, er.endColumn) <= 0) {
        return {
          kind: 'range',
          range: {
            startLine: primary.startLine,
            startColumn: primary.startColumn,
            endLine: er.endLine,
            endColumn: er.endColumn
          }
        }
      }
    }
    const endNote = endResolved?.ok ? endResolved.value.notes.join(' ') : ''
    if (/syntax error/i.test(endNote)) {
      return {
        kind: 'noStatement',
        message: targetCtx.dialect === 'bigquery' ? 'Fix the syntax error in this statement first.' : 'Fix the syntax error in this batch first.'
      }
    }
    if (compareLineCol(primary.startLine, primary.startColumn, trimmed.startLineNumber, trimmed.startColumn) === 0) {
      return { kind: 'range', range: toFormatRange(selection) }
    }
    return { kind: 'noStatement', message: 'Select complete statements.' }
  }

  private connectionKey(live: NonNullable<ReturnType<ConnectionService['get']>>) {
    return `${live.id}:${live.generation}:${this.deps.connections.bindingRevision?.(live) ?? 0}`
  }

  private matchesBinding(model: Monaco.editor.ITextModel, binding: ModelTargetContext): boolean {
    if (this.disposed || model.isDisposed()) return false
    const id = binding.documentId
    if (id && !(this.deps.documents.ownsModel?.(id, model) ?? this.deps.documents.getModel(id) === model)) return false
    const next = this.resolveModelContext(model)
    return !!next && sameTargetContext(binding, next)
  }

  // The binding object is an epoch. A→B→A, disconnect/reconnect, index changes and parking the
  // model permanently retire existing commands even when all the visible fields match again.
  private invalidateBindings() {
    for (const [model, binding] of this.starBindings) {
      if (!this.matchesBinding(model, binding)) this.starBindings.delete(model)
    }
  }

  private captureBinding(model: Monaco.editor.ITextModel, context: ModelTargetContext, editor?: Monaco.editor.ICodeEditor) {
    this.trackModel(model)
    const sameEditor = editor && captureStarEditor(editor)
    const previous = this.starBindings.get(model)
    const binding = previous && sameTargetContext(context, previous) ? previous : context
    const version = model.getVersionId(), created = Date.now()
    this.starBindings.set(model, binding)
    return () => Date.now() >= created && Date.now() - created <= starEditLifetimeMs &&
      this.starBindings.get(model) === binding && this.matchesBinding(model, binding) &&
      model.getVersionId() === version && (!editor || !!sameEditor?.() && editor.getModel() === model && !!this.deps.monaco.editor.getEditors?.().includes(editor) &&
        (!binding.documentId || !this.deps.documents.activeEditors ||
          this.deps.documents.activeEditors(binding.documentId).some(owner => owner === editor)))
  }

  async resolveQueryHintStars(
    model: Monaco.editor.ITextModel, graph: QueryHintsResult, editor: Monaco.editor.ICodeEditor,
    current: () => boolean, eligible?: (star: QueryHintStar['star']) => boolean
  ): Promise<readonly QueryHintStar[]> {
    if (this.disposed || model.isDisposed() || model.getVersionId() !== graph.version || editor.getModel() !== model ||
      model.getValueLength() > languageLimits.documentCharacters || !current() || graph.reasons.includes('budget') ||
      !graph.items.some(item => item.kind === 'star' && (item.source !== undefined || item.sources))) return []
    const ctx = this.resolveModelContext(model)
    if (!ctx || ctx.dialect !== graph.provider || graph.projections && (!ctx.connectionKey || graph.attachSequence === undefined)) return []
    const bound = this.captureBinding(model, ctx, editor)
    const valid = () => bound() && current()
    const text = model.getValue()
    // Passive work may reuse an existing Quick Fix parse. Only the budgeted visible sites can outlive this call.
    const overrides = graph.provider === 'bigquery' && graph.projections && text.includes('@@')
      ? ctx.starSession?.implicit === false ? 'project' : 'both' : undefined
    const targets = this.starsForModel(model, text, graph.version, graph.provider, { overrides })
    const invoke = isModelReadOnly(this.deps.monaco, model) ? undefined : async (target: StarTarget, result: ExpandStarResult) => {
      if (!valid()) return
      await this.runExpandStarConfirm(prepareStarEdit(this.deps.monaco, model, editor, target, text.slice(target.span.start, target.span.end), result, valid))
    }
    // The hot path also requires the backend's exact project proof. A one-part name
    // cannot rule out a temporary shadow after an unverified session execution.
    const defaults = ctx.starSession?.implicit === false ? { project: ctx.defaults.project } : ctx.defaults
    return resolveHotStars(graph, targets, defaults, model.getValueLength(), this.deps.maxExpandColumns ?? DEFAULT_EXPAND_STAR_CAP,
      valid, invoke, eligible)
  }

  private starsForModel(
    model: Monaco.editor.ITextModel,
    text: string,
    version: number,
    dialect: ExpandStarDialect,
    hints?: { overrides?: BigQueryHintOverrides }
  ): readonly StarTarget[] {
    const cached = this.starCache.get(model)
    if (!hints?.overrides && cached && cached.version === version && cached.dialect === dialect) return cached.stars
    let stars: readonly StarTarget[]
    try {
      stars = findStarsInQuery(text, dialect, hints?.overrides)
    } catch {
      stars = []
    }
    if (!hints) this.starCache.set(model, { version, dialect, stars })
    return stars
  }

  private editorIndentOptions(model: Monaco.editor.ITextModel): {
    readonly editorIndentSize?: number
    readonly editorInsertSpaces?: boolean
    readonly editorRulerColumn?: number
  } {
    const modelOpts = typeof model.getOptions === 'function' ? model.getOptions() : undefined
    const indentSize = modelOpts?.indentSize
    const insertSpaces = modelOpts?.insertSpaces
    const ruler = this.deps.rulerColumn?.()
    return {
      ...typeof indentSize === 'number' && indentSize >= 1 && indentSize <= 8 ? { editorIndentSize: indentSize } : {},
      ...typeof insertSpaces === 'boolean' ? { editorInsertSpaces: insertSpaces } : {},
      ...typeof ruler === 'number' && ruler >= 40 && ruler <= 240 ? { editorRulerColumn: ruler } : {}
    }
  }

  private resolveModelContext(model: Monaco.editor.ITextModel): ModelTargetContext | undefined {
    const langId = model.getLanguageId()
    if (langId !== 'sql' && langId !== googleSqlLanguageId) return undefined

    const langCtx = this.deps.documents.languageContext?.(model, id => this.deps.connections.isLive(id))
    if (langCtx?.suspended) return undefined

    const peek = peekModelContext(model)
    if (!langCtx && !peek?.editable) return undefined

    // Only query document tabs support Refresh IntelliSense (editable Peek/Job-Step models have no document tab).
    const documentId = langCtx?.documentId
    const doc = documentId ? this.deps.documents.get(documentId) : undefined
    const rawConnectionId = langCtx?.connectionId
      ?? (doc && isQueryDocument(doc) && !doc.multiMode ? doc.connectionId : undefined)
      ?? peek?.connectionId
    const connection = rawConnectionId ? this.deps.connections.get(rawConnectionId) : undefined
    const live = connection && isLiveConnection(connection) ? connection : undefined
    const rawDatabase = langCtx?.database
      ?? (doc && isQueryDocument(doc) ? doc.database : undefined)
      ?? peek?.database

    const dialect: ExpandStarDialect = langId === googleSqlLanguageId
      || langCtx?.provider === 'bigquery'
      || (doc && isQueryDocument(doc) && documentProvider(doc) === 'bigquery')
      || live?.providerId === 'bigquery'
      ? 'bigquery'
      : 'sqlserver'

    const trustedDefaultSchema = dialect === 'sqlserver'
      && live?.defaultSchema
      // Redirects can change the home database without probing its default schema.
      && (this.deps.connections.bindingRevision?.(live) ?? 0) === 0
      && (!rawDatabase || !live.database || rawDatabase === live.database)
      ? live.defaultSchema
      : undefined
    const sanitizedDatabase = sanitizeFormatDatabase(rawDatabase, dialect)
    const defaults: ExpandStarDefaults = dialect === 'bigquery'
      ? {
        ...live?.server ? { project: live.server } : {},
        ...sanitizedDatabase ? { dataset: sanitizedDatabase } : {}
      }
      : {
        ...sanitizedDatabase ? { database: sanitizedDatabase } : {},
        ...trustedDefaultSchema ? { defaultSchema: trustedDefaultSchema } : {}
      }

    const starSession = dialect === 'bigquery' && documentId
      ? bigQueryStarSession(this.deps.queries, documentId, doc?.bigQueryMode ?? this.deps.settings?.get('queryExecution.bigQuery.queryMode') ?? 'session')
      : undefined
    const { indexState, hasStaleUnits } = this.indexStateFor(live?.id)
    return {
      dialect,
      documentId,
      connectionId: live?.id,
      rawConnectionId,
      targetId: doc?.targetId,
      connectionKey: live ? this.connectionKey(live) : undefined,
      defaults,
      starSession,
      indexState,
      hasStaleUnits
    }
  }

  private indexStateFor(connectionId: string | undefined): { readonly indexState: ExpandStarIndexState; readonly hasStaleUnits: boolean } {
    if (!connectionId) return { indexState: 'disconnected', hasStaleUnits: false }
    const entry = this.deps.indexState?.getSnapshot().indexes[connectionId]
    if (!entry) return { indexState: 'ready', hasStaleUnits: false }
    const status = entry.status
    const hasStaleUnits = (status?.stale ?? 0) > 0
    if (!status) return { indexState: entry.requestId ? 'building' : 'ready', hasStaleUnits }
    if (status.state === 'none') return { indexState: 'none', hasStaleUnits }
    if (status.state === 'building') return { indexState: 'building', hasStaleUnits }
    // Never short-circuit the whole connection when an unrelated DB/dataset is stale; query language.lookup normally.
    return { indexState: 'ready', hasStaleUnits }
  }

  private lookupFor(connectionId: string, connectionKey: string, token: Monaco.CancellationToken): IndexLookup {
    let cache = this.lookupCaches.get(connectionKey)
    if (!cache) {
      cache = new LookupCache((requests, _caller, options) => this.askLookup(connectionId, requests, options))
      this.lookupCaches.set(connectionKey, cache)
    }
    return requests => cache.lookup(requests, undefined, { wait: true, token })
  }

  private async askLookup(connectionId: string, requests: LanguageLookupPath[], options?: LookupAskOptions) {
    if (this.disposed || !this.deps.api.languageLookup) return undefined
    if (options?.token?.isCancellationRequested || this.lookupInFlight >= lookupInFlightCap) return undefined
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined
    this.lookupInFlight++
    let released = false
    let cancelled = false
    let cancelSub: { dispose(): void } | undefined
    const release = () => {
      if (released) return
      released = true
      this.lookupInFlight = Math.max(0, this.lookupInFlight - 1)
    }
    try {
      const call = this.deps.api.languageLookup({
        connectionId,
        requests,
        wait: true,
        ...requestId ? { requestId } : {}
      })
      const result = options?.token
        ? await new Promise<Awaited<typeof call> | undefined>((resolve, reject) => {
          let settled = false
          const onCancel = () => {
            if (settled) return
            settled = true
            cancelled = true
            cancelSub?.dispose()
            release()
            if (requestId) void this.deps.api.languageCancel?.([requestId]).catch(() => {})
            resolve(undefined)
          }
          cancelSub = options.token!.onCancellationRequested(onCancel)
          if (options.token!.isCancellationRequested) {
            onCancel()
            void call.catch(() => {})
            return
          }
          void call.then(
            value => { if (!settled) { settled = true; cancelSub?.dispose(); resolve(value) } },
            error => { if (!settled) { settled = true; cancelSub?.dispose(); reject(error) } }
          )
        })
        : await call
      if (this.disposed || cancelled || options?.token?.isCancellationRequested || !result) return undefined
      return result.ok ? result.value : undefined
    } catch {
      return undefined
    } finally {
      cancelSub?.dispose()
      release()
    }
  }

  private trackModel(model: Monaco.editor.ITextModel): void {
    const uri = model.uri.toString()
    if (this.knownModels.get(uri) === model) return
    const previous = this.knownModels.get(uri)
    if (previous) this.starBindings.delete(previous)
    this.modelDisposables.get(uri)?.dispose()
    this.modelDisposables.delete(uri)
    this.knownModels.set(uri, model)
    if (typeof model.onWillDispose === 'function') {
      const attached = model.onDidChangeAttached?.(() => this.starBindings.delete(model))
      const closing = model.onWillDispose(() => {
        this.starBindings.delete(model)
        if (this.knownModels.get(uri) === model) this.knownModels.delete(uri)
        if (this.modelDisposables.get(uri) === sub) this.modelDisposables.delete(uri)
        sub.dispose()
      })
      const sub = { dispose: () => { attached?.dispose(); closing.dispose() } }
      this.modelDisposables.set(uri, sub)
    }
  }

  private findEditorForModel(model: Monaco.editor.ITextModel): Monaco.editor.IStandaloneCodeEditor | undefined {
    const editors = this.deps.monaco.editor.getEditors?.()
    if (!editors) return undefined
    for (const ed of editors) {
      if (ed.getModel?.() === model) return ed as Monaco.editor.IStandaloneCodeEditor
    }
    return undefined
  }

  private findModel(uri: string): Monaco.editor.ITextModel | undefined {
    const models = this.deps.monaco.editor.getModels?.()
    if (models) {
      const found = models.find(model => model.uri.toString() === uri)
      if (found) return found
    }
    const editors = this.deps.monaco.editor.getEditors?.()
    if (editors) {
      for (const editor of editors) {
        const model = editor.getModel?.()
        if (model && model.uri.toString() === uri) return model
      }
    }
    return this.knownModels.get(uri)
  }

  private syncIndexState(): void {
    if (this.disposed || !this.deps.indexState) return
    const entries = this.deps.indexState.getSnapshot().indexes
    const seen = new Set<string>()
    for (const [connectionId, entry] of Object.entries(entries)) {
      if (!entry) continue
      seen.add(connectionId)
      const sig = JSON.stringify([entry.requestId, entry.status?.state, entry.status?.objects, entry.status?.builtAt,
        entry.status?.stale, entry.status?.staleMark, entry.error])
      if (this.indexSignatures.get(connectionId) !== sig) {
        this.indexSignatures.set(connectionId, sig)
        this.clearConnectionCache(connectionId)
      }
    }
    for (const connectionId of [...this.indexSignatures.keys()]) {
      if (!seen.has(connectionId)) {
        this.indexSignatures.delete(connectionId)
        this.clearConnectionCache(connectionId)
      }
    }
  }

  private pruneLookupCaches(): void {
    for (const key of [...this.lookupCaches.keys()]) {
      const sep = key.indexOf(':')
      const connectionId = sep >= 0 ? key.slice(0, sep) : key
      const conn = this.deps.connections.get(connectionId)
      if (!conn || !isLiveConnection(conn) || this.connectionKey(conn) !== key) {
        this.lookupCaches.delete(key)
      }
    }
  }

  private notifyInfo(message: string): void {
    this.deps.notify?.({ severity: 'info', key: 'sqlQuickFix.info', message })
  }

  private notifyWarning(message: string): void {
    this.deps.notify?.({ severity: 'warning', key: 'sqlQuickFix.warning', message })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
    for (const d of this.modelDisposables.values()) d.dispose()
    this.modelDisposables.clear()
    this.lookupCaches.clear()
    this.indexSignatures.clear()
    this.knownModels.clear()
    this.starBindings.clear()
  }
}
