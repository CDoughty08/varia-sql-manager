import { isBigQueryName } from '../bigquery/names'
import { googleSqlNiladicFunctions, googleSqlReservedKeywords } from '../googlesql/catalog'
import { quoteGoogleSqlName } from '../googlesql/dialect'
import { scanGoogleSql } from '../googlesql/lexer'
import { languageLookupLimits, type LanguageLookupAnswer, type LanguageLookupPath } from '../language-lookup'
import { languageLimits } from '../language-service'
import { lexSql, reservedKeywords as tsqlReservedKeywords } from '../sql/lexer'
import type { IndexLookup, TextSpan } from './model'

/** Supported SQL dialects for `SELECT *` expansion (matches `ProviderId`). */
export type ExpandStarDialect = 'sqlserver' | 'bigquery'

/** Default maximum number of columns expanded without explicit confirmation. */
export const DEFAULT_EXPAND_STAR_CAP = 200

const MAX_CTE_DEPTH = 16
const MAX_COLLECT_OBJECT_STEPS = 4_096
const MAX_LOOKUP_PATHS = 64
const MAX_PARSE_DEPTH = 64
const MAX_EXPAND_STAR_BUDGET_COLUMNS = 10_000
const PIVOT_UNINDEXABLE_REASON = 'PIVOT/UNPIVOT output columns depend on pivot expressions and cannot be expanded from the base table.'
const TSQL_PLAIN_IDENT = /^[\p{L}_][\p{L}\p{Nd}_$@#]*$/u
const BIGQUERY_PSEUDO_COLUMNS = new Set(['_table_suffix', '_partitiontime', '_partitiondate', '_file_name'])
const GOOGLE_SQL_RESERVED: ReadonlySet<string> = new Set(googleSqlReservedKeywords)
const BARE_NON_COLUMN_KEYWORDS = new Set([
  'NULL', 'TRUE', 'FALSE',
  ...googleSqlNiladicFunctions,
  'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'USER'
])

/** Default container context used to resolve 1- and 2-part object names against `language.lookup`. */
export interface ExpandStarDefaults {
  /** SQL Server active database (overridden by an earlier `USE <db>` in the same script). */
  readonly database?: string
  /** SQL Server default schema (optional; `'*'` wildcard lookup is used when omitted). */
  readonly defaultSchema?: string
  /** BigQuery billing/default project for 1- and 2-part table names. */
  readonly project?: string
  /** BigQuery default dataset for 1-part table names. */
  readonly dataset?: string
}

/** One BigQuery `* REPLACE (expr AS alias)` substitution item. */
export interface StarReplaceItem {
  /** UTF-16 span in the original document, excluding AS and the alias. */
  readonly expressionSpan?: TextSpan
  /** Expression text before `AS`, trimmed. */
  readonly expression: string
  /** Unquoted target column name after `AS`. */
  readonly alias: string
}

/** A table, view, CTE, derived table, or TVF source referenced in a `SELECT`'s `FROM` clause. */
export type StarFromSource = { readonly span?: TextSpan } & (
  | {
    readonly kind: 'object'
    readonly parts: readonly string[]
    readonly alias?: string
    readonly refName: string
    readonly databaseOverride?: string
  }
  | {
    readonly kind: 'cte'
    readonly cteName: string
    readonly alias?: string
    readonly refName: string
  }
  | {
    readonly kind: 'derived'
    readonly alias?: string
    readonly refName?: string
    readonly explicitColumns?: readonly string[]
    readonly selectBlock?: ParsedSelectBlock
    readonly values?: true
  }
  | {
    readonly kind: 'other'
    readonly alias?: string
    readonly refName?: string
    readonly unindexableReason?: string
  }
)

/** A `JOIN ... USING (col1, col2)` clause coalescing columns across the participating source indices. */
export interface StarUsingJoin {
  readonly columns: readonly string[]
  readonly sourceIndices: readonly number[]
  /** A parenthesized ON join can contribute several right-hand sources. */
  readonly rightStart?: number
}

/** O(1) parent-chained lexical CTE scope avoiding quadratic Map copying across large WITH chains. */
interface CteScope {
  readonly parent?: CteScope
  readonly entries?: ReadonlyMap<string, { readonly cte: ParsedCte; readonly order: number }>
  readonly visibleUpTo: number
  readonly google?: {
    rangeBudget: number
    joinBudget: number
    beginStatement(start: number): void
    tableParts(parts: readonly string[], start: number): readonly string[] | undefined
  }
  readonly hasRange?: (lower: string) => boolean
}

const EMPTY_CTE_SCOPE: CteScope = { visibleUpTo: -1 }

// A USING key can touch every preceding input. Nested groups and successive pipe stages
// can also copy all those links. Stop the statement before allocating a quadratic plan.
const joinBudgetExceeded = Symbol('join budget')
function chargeJoin(scope: CteScope, links: number) {
  if (scope.google && (scope.google.joinBudget -= links) < 0) throw joinBudgetExceeded
}

// Use a broader shadow check for SQL Server, where a local name can match under
// a different case, accent or width. Resolution still requires exact spelling.
function cteKey(scope: CteScope, name: string): string {
  return scope.google ? name.toLowerCase() : name.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\u30a1-\u30f6\u30fd]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/ẞ/g, 'SS').toUpperCase().trimEnd()
}

function lookupCte(scope: CteScope, name: string): ParsedCte | undefined {
  const key = cteKey(scope, name)
  let cur: CteScope | undefined = scope
  while (cur) {
    const found = cur.entries?.get(key)
    if (found && found.order <= cur.visibleUpTo) return found.cte
    cur = cur.parent
  }
  return undefined
}

/** A parsed `SELECT` block containing its `FROM` sources and visible `WITH` CTEs. */
export interface ParsedSelectBlock {
  readonly blockSpan: TextSpan
  readonly selectClauseSpan: TextSpan
  readonly sources: readonly StarFromSource[]
  readonly usingJoins?: readonly StarUsingJoin[]
  readonly selectItems: readonly ParsedSelectItem[]
  readonly cteScope: CteScope
}

interface ParsedCte {
  readonly name: string
  readonly ambiguous?: boolean
  readonly explicitColumns?: readonly string[]
  bodyBlock?: ParsedSelectBlock
}

type ParsedSelectItem =
  | {
    readonly kind: 'star'
    readonly span: TextSpan
    readonly qualifier?: readonly string[]
    readonly qualifierRaw?: string
    readonly exceptColumns: readonly string[]
    readonly invalidModifiers?: boolean
    readonly replaceItems: readonly StarReplaceItem[]
  }
  | {
    readonly kind: 'column'
    readonly name?: string
  }

/** A detected `SELECT *` or `SELECT qualifier.*` target in a query. */
export interface StarTarget {
  /** Exact character range `[start, end)` to replace (includes qualifier and BigQuery `EXCEPT`/`REPLACE`). */
  readonly span: TextSpan
  /** A wildcard can separate adjacent SQL words by itself. An expanded column name cannot. */
  readonly spaceBefore?: true
  readonly spaceAfter?: true
  /** Character range of the enclosing `SELECT ... FROM` list. */
  readonly selectClauseSpan: TextSpan
  /** Character range of the enclosing `SELECT` query block. */
  readonly blockSpan: TextSpan
  /** Unquoted qualifier segments before `.*` (e.g. `['o']` or `['dbo', 'Orders']`), undefined for bare `*`. */
  readonly qualifier?: readonly string[]
  /** Display label for Quick Fix titles (e.g. `'*'` or `'o.*'`). */
  readonly label: string
  /** Column names excluded via BigQuery `* EXCEPT (...)`. */
  readonly exceptColumns: readonly string[]
  /** Keep a malformed site addressable so caret matching cannot fall through to a different wildcard. */
  readonly invalidModifiers?: boolean
  /** Substitutions specified via BigQuery `* REPLACE (expr AS col, ...)`. */
  readonly replaceItems: readonly StarReplaceItem[]
  /** Table/CTE/derived sources in this `SELECT`'s `FROM` clause. */
  readonly sources: readonly StarFromSource[]
  /** Internal parsed block context used for CTE/subquery resolution. */
  readonly block: ParsedSelectBlock
  /** True when this `SELECT *` sits directly inside an `EXISTS (...)` subquery (where expanding `*` is usually noise). */
  readonly inExists?: boolean
}

/** One contributing column in the original projection. */
export interface ExpandedColumnInput {
  readonly sourceKind: StarFromSource['kind']
  /** Zero-based index in selectedStarSources, one-based ordinal within that source. */
  readonly sourceIndex: number
  readonly ordinal: number
  readonly name: string
  readonly path?: readonly string[]
  readonly span?: TextSpan
}

export interface ExpandedColumnEntry {
  readonly inputs?: readonly ExpandedColumnInput[]
  readonly replacementSpan?: TextSpan
  /** Unquoted column name. */
  readonly name: string
  /** Qualifier prefix applied (already formatted for the dialect), if any. */
  readonly qualifier?: string
  /** Emitted SQL text for this select item (e.g. `o.[Order]` or `UPPER(name) AS name`). */
  readonly sql: string
  /** True when substituted via BigQuery `* REPLACE (...)`. */
  readonly replaced?: boolean
}

export type ExpandStarIndexState = 'ready' | 'building' | 'none' | 'disconnected' | 'stale'

export interface ExpandStarOptions {
  readonly dialect: ExpandStarDialect
  readonly defaults: ExpandStarDefaults
  /** Cached `language.lookup` function; omit or pass `undefined` when disconnected. */
  readonly lookup?: IndexLookup
  /** Current index state when known (`'stale'` or `'disconnected'` skips cleanly with an advisory message). */
  readonly indexState?: ExpandStarIndexState
  /** Maximum columns to expand without confirmation (default `200`). */
  readonly maxColumns?: number
  /** When `true`, emit the replacement even if `columnCount > maxColumns` (after explicit user confirmation). */
  readonly allowOverCap?: boolean
  /** Separator between expanded columns (default `', '`). */
  readonly separator?: string
  /** Maximum replacement text length allowed before bailing out (defaults to `languageLimits.documentCharacters`). */
  readonly maxReplacementCharacters?: number
}

export type ExpandStarStatus =
  | 'ok'
  | 'capExceeded'
  | 'noStar'
  | 'noSources'
  | 'disconnected'
  | 'indexUnavailable'
  | 'indexStale'
  | 'truncated'
  | 'unresolvedSource'
  | 'structWildcard'
  | 'noColumns'

export interface ExpandStarResult {
  readonly status: ExpandStarStatus
  readonly target?: StarTarget
  /** Replacement SQL text (populated for `'ok'` and `'capExceeded'`). */
  readonly replacement?: string
  /** Total emitted columns after `EXCEPT` filtering. */
  readonly columnCount: number
  /** Effective column cap applied. */
  readonly maxColumns: number
  /** Detailed resolved column entries (populated for `'ok'` and `'capExceeded'`). */
  readonly columns?: readonly ExpandedColumnEntry[]
  /** Human-readable advisory message when skipped or confirmation is required. */
  readonly message?: string
  /** Source names that could not be resolved from the index. */
  readonly unresolvedSources?: readonly string[]
  /** True when refreshing the local catalog index could resolve this failure (false for `#temp`, `@t`, TVFs, `PIVOT`, `COLUMN_SET`, ambiguous schema). */
  readonly canRefresh?: boolean
  /** True when expansion bailed out early because column count or replacement text length exceeded the safe budget. */
  readonly budgetExceeded?: boolean
}

/** Expanded expressions must stay identifiers, including names of functions callable without parentheses. */
export function quoteSqlIdentifier(name: string, dialect: ExpandStarDialect): string {
  const upper = name.toUpperCase()
  if (dialect === 'bigquery') return googleSqlNiladicFunctions.some(word => word === upper)
    ? '`' + name + '`' : quoteGoogleSqlName(name)
  if (TSQL_PLAIN_IDENT.test(name) && !tsqlReservedKeywords.has(upper) && upper !== 'GO') return name
  return `[${name.replaceAll(']', ']]')}]`
}

// ── Unified dialect token stream ──

interface NormToken {
  readonly kind: 'word' | 'quoted' | 'punctuation' | 'string' | 'number' | 'variable' | 'other'
  readonly start: number
  readonly end: number
  readonly text: string
  readonly upper: string
  readonly parts: readonly string[]
  readonly lineStart?: boolean
  readonly unknownName?: boolean
}

function domainProjectPrefix(body: string): string | undefined {
  const space = body.search(/\s/)
  const head = space < 0 ? body : body.slice(0, space)
  const colon = head.indexOf(':')
  if (colon <= 0) return undefined
  const domain = head.slice(0, colon)
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return undefined
  const dot = head.indexOf('.', colon + 1)
  return dot < 0 ? head : head.slice(0, dot)
}

function splitBigQueryQuoted(body: string): string[] {
  const prefix = domainProjectPrefix(body)
  if (!prefix) return body.split('.')
  return prefix.length === body.length ? [prefix] : [prefix, ...body.slice(prefix.length + 1).split('.')]
}

/** A word's keyword. The FROM of `a IS [NOT] DISTINCT FROM b` compares values and starts no clause, so it counts as part of DISTINCT. */
export function keywordOf(text: string, before: readonly { readonly upper: string }[]): string {
  const upper = text.toUpperCase()
  if (upper !== 'FROM' || before.at(-1)?.upper !== 'DISTINCT') return upper
  const lead = before.at(-2)?.upper
  return lead === 'IS' || lead === 'NOT' && before.at(-3)?.upper === 'IS' ? 'DISTINCT' : upper
}

function tokenizeForDialect(sql: string, dialect: ExpandStarDialect): NormToken[] {
  const out: NormToken[] = []
  if (dialect === 'sqlserver') {
    const raw = lexSql(sql)
    let sawNewline = true
    for (const token of raw) {
      if (token.kind === 'newline') { sawNewline = true; continue }
      if (token.kind === 'space' || token.kind === 'lineComment' || token.kind === 'blockComment' || token.kind === 'sqlcmd') continue
      const text = sql.slice(token.start, token.end)
      const lineStart = sawNewline
      sawNewline = false
      if (token.kind === 'word') {
        out.push({ kind: 'word', start: token.start, end: token.end, text, upper: keywordOf(text, out), parts: [text], lineStart })
      } else if (token.kind === 'temp') {
        out.push({ kind: 'word', start: token.start, end: token.end, text, upper: text.toUpperCase(), parts: [text], lineStart })
      } else if (token.kind === 'bracketed') {
        const closed = text.length >= 2 && text.endsWith(']')
        const unquoted = (closed ? text.slice(1, -1) : text.slice(1)).replaceAll(']]', ']')
        out.push({ kind: 'quoted', start: token.start, end: token.end, text, upper: '', parts: [unquoted], lineStart })
      } else if (token.kind === 'quoted') {
        const closed = text.length >= 2 && text.endsWith('"')
        const unquoted = (closed ? text.slice(1, -1) : text.slice(1)).replaceAll('""', '"')
        out.push({ kind: 'quoted', start: token.start, end: token.end, text, upper: '', parts: [unquoted], lineStart })
      } else if (token.kind === 'string') {
        out.push({ kind: 'string', start: token.start, end: token.end, text, upper: '', parts: [], lineStart })
      } else if (token.kind === 'number') {
        out.push({ kind: 'number', start: token.start, end: token.end, text, upper: '', parts: [], lineStart })
      } else if (token.kind === 'variable') {
        out.push({ kind: 'variable', start: token.start, end: token.end, text, upper: text.toUpperCase(), parts: [text], lineStart })
      } else {
        out.push({ kind: 'punctuation', start: token.start, end: token.end, text, upper: '', parts: [], lineStart })
      }
    }
    return out
  }

  const raw = scanGoogleSql(sql)
  for (let idx = 0; idx < raw.length; idx++) {
    const token = raw[idx]
    if (token.kind === 'whitespace' || token.kind === 'comment') continue
    const text = sql.slice(token.start, token.end)
    if (token.kind === 'word') {
      // In GoogleSQL even a reserved word after a dot is a path component, never a clause.
      const upper = out.at(-1)?.text === '.' ? '' : keywordOf(text, out)
      out.push({ kind: 'word', start: token.start, end: token.end, text, upper, parts: [text] })
    } else if (token.kind === 'quotedIdentifier') {
      // Dots in a range alias or CTE name are literal. Only a table path can split a quoted token.
      const body = text.slice(1, -1)
      out.push({ kind: 'quoted', start: token.start, end: token.end, text, upper: '', parts: [body],
        ...token.open || !body || body.includes('\\') ? { unknownName: true } : {} })
    } else if (token.kind === 'string') {
      out.push({ kind: 'string', start: token.start, end: token.end, text, upper: '', parts: [] })
    } else if (token.kind === 'number') {
      // Handle dashed BigQuery project IDs ending in digits before a dot (`my-proj-123.sales.orders`).
      if (text.length >= 2 && text.endsWith('.') && /^\d+\.$/.test(text) && raw[idx + 1]?.kind === 'word' && raw[idx + 1].start === token.end) {
        const num = text.slice(0, -1)
        out.push({ kind: 'number', start: token.start, end: token.end - 1, text: num, upper: '', parts: [] })
        out.push({ kind: 'punctuation', start: token.end - 1, end: token.end, text: '.', upper: '', parts: [] })
      } else {
        out.push({ kind: 'number', start: token.start, end: token.end, text, upper: '', parts: [] })
      }
    } else if (token.kind === 'parameter' || token.kind === 'systemVariable') {
      out.push({ kind: 'variable', start: token.start, end: token.end, text, upper: text.toUpperCase(), parts: [text] })
    } else {
      out.push({ kind: 'punctuation', start: token.start, end: token.end, text, upper: '', parts: [] })
    }
  }
  return out
}

// ── Statement & SELECT block parser ──

const isIdent = (tok: NormToken | undefined): tok is NormToken => !!tok && (tok.kind === 'word' || tok.kind === 'quoted')
const isWord = (tok: NormToken | undefined, ...words: string[]): boolean => !!tok && tok.kind === 'word' && words.includes(tok.upper)
const isPunct = (tok: NormToken | undefined, ...chars: string[]): boolean => !!tok && tok.kind === 'punctuation' && chars.includes(tok.text)

const SELECT_LIST_END = new Set([
  'FROM', 'INTO', 'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT',
  'OFFSET', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'FOR', 'OPTION'
])

const FROM_CLAUSE_END = new Set([
  'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH',
  'UNION', 'INTERSECT', 'EXCEPT', 'FOR', 'OPTION', 'SET', 'INTO', 'WHEN', 'VALUES', 'SELECT'
])

const TSQL_STMT_BOUNDARIES = new Set([
  'END', 'ELSE', 'IF', 'BEGIN', 'RETURN', 'DECLARE', 'EXEC', 'EXECUTE', 'PRINT',
  'UPDATE', 'DELETE', 'INSERT', 'MERGE', 'WITH', 'WHILE', 'CREATE', 'ALTER', 'DROP',
  'COMMIT', 'ROLLBACK', 'WAITFOR', 'RAISERROR', 'SET', 'USE',
  'BREAK', 'CONTINUE'
])

function isTsqlStmtBoundary(tokens: readonly NormToken[], idx: number, end: number): boolean {
  const tok = tokens[idx]
  if (tok.kind !== 'word' || !TSQL_STMT_BOUNDARIES.has(tok.upper)) return false
  if (isWithTableHint(tokens, idx, end)) return false
  // Never treat a token as a statement boundary when used as a qualified member or explicit alias (e.g. `dbo.Throw`, `AS Throw`).
  if (idx > 0 && (isPunct(tokens[idx - 1], '.') || isWord(tokens[idx - 1], 'AS'))) return false
  if (tok.upper === 'MERGE' && idx + 1 < end && isWord(tokens[idx + 1], 'JOIN')) return false
  return true
}

const TSQL_TABLE_HINT_WORDS = new Set([
  'NOLOCK', 'READUNCOMMITTED', 'UPDLOCK', 'HOLDLOCK', 'ROWLOCK', 'TABLOCK', 'TABLOCKX',
  'PAGLOCK', 'READPAST', 'READCOMMITTED', 'READCOMMITTEDLOCK', 'REPEATABLEREAD',
  'SERIALIZABLE', 'NOWAIT', 'FORCESEEK', 'FORCESCAN', 'NOEXPAND', 'INDEX', 'KEEPIDENTITY',
  'KEEPDEFAULTS', 'IGNORE_CONSTRAINTS', 'IGNORE_TRIGGERS', 'SNAPSHOT', 'XLOCK', 'FASTFIRSTROW'
])

const JOIN_START_WORDS = new Set([
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER', 'STRAIGHT_JOIN', 'APPLY'
])

function joinWord(tokens: readonly NormToken[], at: number, dialect: ExpandStarDialect) {
  if (!JOIN_START_WORDS.has(tokens[at].upper)) return false
  // `LEFT(` and `RIGHT(` call the string functions.
  if (isWord(tokens[at], 'LEFT', 'RIGHT') && isPunct(tokens[at + 1], '(')) return false
  if (dialect === 'bigquery') return !isWord(tokens[at], 'APPLY', 'STRAIGHT_JOIN')
  if (isWord(tokens[at], 'NATURAL', 'STRAIGHT_JOIN')) return false
  return !isWord(tokens[at], 'APPLY') || isWord(tokens[at - 1], 'CROSS', 'OUTER')
}

function joinHint(tokens: readonly NormToken[], at: number, end: number, dialect: ExpandStarDialect) {
  return dialect === 'sqlserver' && at + 1 < end && isWord(tokens[at + 1], 'JOIN') &&
    isWord(tokens[at], 'LOOP', 'HASH', 'MERGE', 'REMOTE')
}

// The dialects share list scanners, but not all their clause words. A false end here would
// let a local SELECT advertise a complete projection containing only its first few columns.
function clauseWord(tokens: readonly NormToken[], at: number, end: number, dialect: ExpandStarDialect) {
  const word = tokens[at].upper
  if (dialect === 'bigquery') return GOOGLE_SQL_RESERVED.has(word)
  if (word === 'WINDOW') return at + 3 < end && isIdent(tokens[at + 1]) &&
    isWord(tokens[at + 2], 'AS') && (isPunct(tokens[at + 3], '(') || isIdent(tokens[at + 3]))
  return tsqlReservedKeywords.has(word)
}

const SET_OP_WORDS = new Set(['UNION', 'INTERSECT', 'EXCEPT'])

function isPipeOp(tokens: readonly NormToken[], idx: number, end: number, dialect: ExpandStarDialect): boolean {
  return dialect === 'bigquery'
    && idx + 1 < end
    && isPunct(tokens[idx], '|')
    && isPunct(tokens[idx + 1], '>')
    && tokens[idx].end === tokens[idx + 1].start
}

function isForSystemTime(tokens: readonly NormToken[], idx: number, end: number): boolean {
  return isWord(tokens[idx], 'FOR') && idx + 1 < end && isWord(tokens[idx + 1], 'SYSTEM_TIME')
}

function isWithTableHint(tokens: readonly NormToken[], idx: number, end: number): boolean {
  return isWord(tokens[idx], 'WITH') && idx + 1 < end && isPunct(tokens[idx + 1], '(')
}

function isLegacyTsqlTableHint(tokens: readonly NormToken[], openIdx: number, end: number, match: Int32Array): boolean {
  const close = match[openIdx]
  if (close <= openIdx + 1 || close >= end) return false
  let hasHintWord = false
  for (let k = openIdx + 1; k < close; k++) {
    const tok = tokens[k]
    if (isPunct(tok, ',')) continue
    if (tok.kind === 'word' && TSQL_TABLE_HINT_WORDS.has(tok.upper)) {
      hasHintWord = true
      if (tok.upper === 'INDEX' && k + 1 < close && isPunct(tokens[k + 1], '(')) {
        const innerClose = match[k + 1]
        if (innerClose > k + 1 && innerClose < close) k = innerClose
      }
      continue
    }
    return false
  }
  return hasHintWord
}

function isSelectListEnd(tokens: readonly NormToken[], idx: number, end: number, dialect: ExpandStarDialect, caseDepth: number): boolean {
  if (isPipeOp(tokens, idx, end, dialect)) return true
  if (caseDepth > 0) return false
  const tok = tokens[idx]
  if (tok.kind !== 'word') return false
  if (dialect === 'sqlserver' && tok.upper === 'FOR' && idx >= 2 &&
    isWord(tokens[idx - 1], 'VALUE') && isWord(tokens[idx - 2], 'NEXT')) return false
  if (SELECT_LIST_END.has(tok.upper) && clauseWord(tokens, idx, end, dialect)) return true
  if (dialect === 'sqlserver' && (isTsqlStmtBoundary(tokens, idx, end) || tok.upper === 'SELECT')) return true
  return false
}

function isFromClauseEnd(tokens: readonly NormToken[], idx: number, end: number, dialect: ExpandStarDialect, caseDepth: number): boolean {
  if (isPipeOp(tokens, idx, end, dialect)) return true
  if (caseDepth > 0) return false
  if (isForSystemTime(tokens, idx, end)) return false
  const tok = tokens[idx]
  if (tok.kind !== 'word') return false
  if (FROM_CLAUSE_END.has(tok.upper) && clauseWord(tokens, idx, end, dialect)) return true
  if (dialect === 'sqlserver' && isTsqlStmtBoundary(tokens, idx, end)) return true
  return false
}

function isBlockEnd(tokens: readonly NormToken[], idx: number, end: number, dialect: ExpandStarDialect, caseDepth: number): boolean {
  if (isPipeOp(tokens, idx, end, dialect)) return true
  if (caseDepth > 0) return false
  const tok = tokens[idx]
  if (tok.kind !== 'word') return false
  if (SET_OP_WORDS.has(tok.upper)) return true
  if (dialect === 'sqlserver') {
    if (tok.upper === 'SELECT') return true
    if (isTsqlStmtBoundary(tokens, idx, end)) return true
  }
  return false
}

interface StatementSlice {
  readonly tokens: readonly NormToken[]
  readonly databaseOverride?: string
}

const USE_PRECEDED_NON_STMT = new Set([
  'AS', 'FROM', 'JOIN', 'INTO', 'ON', 'WHERE', 'SELECT', 'SET', 'AND', 'OR', 'NOT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'BY', 'TABLE'
])

/** Splits tokens into top-level statements by `;`, T-SQL standalone `GO` lines, and T-SQL `USE <db>` switches (with or without `;`). */
function splitStatements(tokens: readonly NormToken[], dialect: ExpandStarDialect): StatementSlice[] {
  const slices: StatementSlice[] = []
  let depth = 0
  let start = 0
  let currentDb: string | undefined

  const pushSlice = (end: number) => {
    if (end <= start) { start = end + 1; return }
    const slice = tokens.slice(start, end)
    slices.push({ tokens: slice, databaseOverride: currentDb })
    start = end + 1
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (isPunct(tok, '(')) { depth++; continue }
    if (isPunct(tok, ')')) { if (depth > 0) depth--; continue }
    if (depth === 0 && isPunct(tok, ';')) {
      pushSlice(i)
      continue
    }
    if (depth === 0 && dialect === 'sqlserver' && tok.lineStart && isWord(tok, 'GO')) {
      const next = tokens[i + 1]
      const goAlone = !next || next.lineStart || (next.kind === 'number' && (!tokens[i + 2] || tokens[i + 2].lineStart))
      if (goAlone) {
        pushSlice(i)
        if (next && !next.lineStart && next.kind === 'number') { i++; start = i + 1 }
        continue
      }
    }
    if (depth === 0 && dialect === 'sqlserver' && isWord(tok, 'USE') && i + 1 < tokens.length && isIdent(tokens[i + 1])) {
      const prev = i > start ? tokens[i - 1] : undefined
      const isStmtBoundary = i === start || (
        prev !== undefined
        && !isPunct(prev, '.', ',', '(', '=', '+', '-', '*', '/')
        && !(prev.kind === 'word' && USE_PRECEDED_NON_STMT.has(prev.upper))
      )
      if (isStmtBoundary) {
        if (i > start) pushSlice(i)
        currentDb = tokens[i + 1].parts[0]
        i++
        start = i + 1
      }
    }
  }
  if (start < tokens.length) pushSlice(tokens.length)
  return slices
}

function buildParenMap(tokens: readonly NormToken[]): Int32Array {
  const match = new Int32Array(tokens.length).fill(-1)
  const stack: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) stack.push(i)
    else if (isPunct(tokens[i], ')') && stack.length > 0) {
      const open = stack.pop()!
      match[open] = i
      match[i] = open
    }
  }
  return match
}

// Only the hint path has an independent backend proof of the exact catalog path. Ordinary
// Quick Fix and cost checks continue to treat changed defaults as unknown.
export type BigQueryHintOverrides = 'project' | 'both'

function googleScriptScope(tokens: readonly NormToken[], sql: string, hints?: BigQueryHintOverrides): CteScope {
  const temporary = new Map<string, number>()
  // Undefined uses the tab default. Null means a SET left the value unknown until the next assignment.
  const assignments = new Map<number, { kind: 'project' | 'dataset', value: string | null | undefined }>()
  let scriptProject: string | null | undefined, scriptDataset: string | null | undefined
  let dataset = Infinity, project = Infinity
  let targets = false, dynamic = false, omitDataset = false
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (isWord(token, 'SET')) targets = true
    else if (isPunct(token, ';', '=') || isWord(token, 'OPTIONS')) targets = false
    else if (targets && (token.upper === '@@DATASET_ID' || token.upper === '@@DATASET_PROJECT_ID')) {
      const kind = token.upper === '@@DATASET_ID' ? 'dataset' : 'project'
      // As in GoogleSqlScanner, the job omits its default dataset even before this statement.
      if (kind === 'project') omitDataset = true
      if (hints && (kind === 'project' || hints === 'both') && (i === 1 || isPunct(tokens[i - 2], ';')) &&
        isWord(tokens[i - 1], 'SET') && isPunct(tokens[i + 1], '=')) {
        const rhs = isPunct(tokens[i + 3], ';') ? tokens[i + 2] : undefined
        const literal = rhs?.kind === 'string' && (rhs.text[0] === "'" || rhs.text[0] === '"') ? rhs.text.slice(1, -1) : ''
        const reset = kind === 'project' && isWord(rhs, 'NULL')
        const value = reset ? undefined : isBigQueryName(kind, literal) ? literal : null
        assignments.set(tokens[i - 1].start, { kind, value })
      } else if (kind === 'dataset') dataset = Math.min(dataset, token.start)
      else project = Math.min(project, token.start)
    }
    if (isWord(token, 'CALL') && isIdent(tokens[i + 1]) || isWord(token, 'EXECUTE') && isWord(tokens[i + 1], 'IMMEDIATE')) {
      dynamic ||= isWord(token, 'EXECUTE')
      project = Math.min(project, token.start)
    }
    if (!isWord(token, 'TEMP', 'TEMPORARY') || !isWord(tokens[i + 1], 'TABLE')) continue
    let at = i + 2
    if (isWord(tokens[at], 'IF') && isWord(tokens[at + 1], 'NOT') && isWord(tokens[at + 2], 'EXISTS')) at += 3
    const name = readMultipartName(tokens, at, tokens.length, 'bigquery', true)
    if (!name || tokens[at].unknownName || tokens[name.next - 1].unknownName ||
      name.parts.length !== 1 && !(name.parts.length === 2 && name.parts[0].toUpperCase() === '_SESSION')) {
      dataset = Math.min(dataset, token.start)
      continue
    }
    const key = name.parts[name.parts.length - 1].toLowerCase()
    if (!temporary.has(key)) temporary.set(key, token.start)
  }
  if (dynamic && /@@dataset_project_id/i.test(sql)) dataset = 0
  return {
    visibleUpTo: -1,
    google: {
      rangeBudget: sql.length * 4,
      joinBudget: 0,
      beginStatement(start) {
        const assignment = assignments.get(start)
        if (assignment?.kind === 'project') scriptProject = assignment.value
        else if (assignment) scriptDataset = assignment.value
      },
      tableParts(parts, start) {
        if (parts.length >= 3) return parts
        if (start >= project || scriptProject === null || parts.length === 2 && parts[0].toUpperCase() === '_SESSION') return
        if (parts.length === 1) {
          if (start >= dataset || scriptDataset === null || start >= (temporary.get(parts[0].toLowerCase()) ?? Infinity)) return
          if (scriptDataset) parts = [scriptDataset, ...parts]
          else if (omitDataset) return
        }
        return scriptProject ? [scriptProject, ...parts] : parts
      }
    }
  }
}

// A path beginning with an earlier range variable may be an implicit UNNEST. Index only
// preceding sources, once per FROM, retaining outer ranges for correlated subqueries.
function withRanges(outer: CteScope, sources: readonly StarFromSource[]): CteScope {
  const { google } = outer
  if (!google) return outer
  const names = new Set<string>()
  let seen = 0
  return {
    ...outer,
    hasRange(key) {
      if (google.rangeBudget < 0 || sources.length > MAX_COLLECT_OBJECT_STEPS) return true
      while (seen < sources.length) {
        const name = sources[seen++].refName
        // Repeated pipe stages can inherit the same long aliases. Bound their aggregate work.
        google.rangeBudget -= 1 + (name?.length ?? 0)
        if (google.rangeBudget < 0) return true
        if (name) names.add(name.toLowerCase())
      }
      return names.has(key) || !!outer.hasRange?.(key)
    }
  }
}

/** Reads a multi-part name (handling T-SQL `db..table` and BigQuery dashed unquoted project segments like `my-proj.ds.tbl`). */
function readMultipartName(
  tokens: readonly NormToken[],
  from: number,
  end: number,
  dialect: ExpandStarDialect,
  table = false
): { readonly parts: string[]; readonly next: number; readonly startOffset: number; readonly endOffset: number } | undefined {
  if (from >= end || !isIdent(tokens[from])) return undefined
  const parts: string[] = []
  const startOffset = tokens[from].start
  let endOffset = tokens[from].end
  let i = from

  const readSegment = (): boolean => {
    if (i >= end) return false
    const tok = tokens[i]
    if (tok.kind === 'quoted') {
      const segments = table && dialect === 'bigquery' ? splitBigQueryQuoted(tok.parts[0]) : tok.parts
      for (const part of segments) parts.push(part)
      endOffset = tok.end
      i++
      return true
    }
    if (tok.kind !== 'word') return false
    let seg = tok.text
    endOffset = tok.end
    i++
    // BigQuery unquoted project IDs may contain dashes (e.g. `my-proj-123.dataset.table`).
    if (dialect === 'bigquery') {
      while (i + 1 < end && isPunct(tokens[i], '-') && tokens[i].start === endOffset
        && (tokens[i + 1].kind === 'word' || tokens[i + 1].kind === 'number')
        && tokens[i + 1].start === tokens[i].end) {
        seg += '-' + tokens[i + 1].text
        endOffset = tokens[i + 1].end
        i += 2
      }
    }
    parts.push(seg)
    return true
  }

  if (!readSegment()) return undefined
  while (i < end && isPunct(tokens[i], '.')) {
    // Stop before `.*` so the caller sees the `.` and `*`.
    if (i + 1 < end && isPunct(tokens[i + 1], '*')) break
    // T-SQL omitted schema (`db..table`).
    if (dialect === 'sqlserver' && i + 1 < end && isPunct(tokens[i + 1], '.')) {
      parts.push('')
      i++
      continue
    }
    if (i + 1 >= end || !isIdent(tokens[i + 1])) break
    i++
    if (!readSegment()) break
  }

  return parts.length ? { parts, next: i, startOffset, endOffset } : undefined
}

function isAliasToken(tok: NormToken | undefined, dialect: ExpandStarDialect): boolean {
  if (!tok) return false
  if (tok.kind === 'quoted') return true
  if (tok.kind !== 'word') return false
  if (dialect === 'bigquery') return !GOOGLE_SQL_RESERVED.has(tok.upper)
  return !tsqlReservedKeywords.has(tok.upper) && tok.upper !== 'GO'
}

/** Parses optional `[AS] alias` starting at `at`. */
function readOptionalAlias(tokens: readonly NormToken[], at: number, end: number, dialect: ExpandStarDialect): { readonly alias: string; readonly next: number } | undefined {
  if (at >= end) return undefined
  if (isWord(tokens[at], 'AS') && at + 1 < end && isIdent(tokens[at + 1])) {
    const aliasTok = tokens[at + 1]
    return { alias: aliasTok.parts[0], next: at + 2 }
  }
  // A bare range alias named PIVOT or UNPIVOT must shadow a same-named CTE.
  if (isAliasToken(tokens[at], dialect) && !(dialect === 'bigquery' && isPivotOperatorAt(tokens, at, end)) &&
    !joinHint(tokens, at, end, dialect) && !joinWord(tokens, at, dialect)) {
    return { alias: tokens[at].parts[0], next: at + 1 }
  }
  return undefined
}

/** Skips BigQuery's `WITH OFFSET [[AS] name]` after an array. */
function skipOffset(tokens: readonly NormToken[], at: number, end: number): number {
  if (at + 1 >= end || !isWord(tokens[at], 'WITH') || !isWord(tokens[at + 1], 'OFFSET')) return at
  return readOptionalAlias(tokens, at + 2, end, 'bigquery')?.next ?? at + 2
}

function isTableHint(tokens: readonly NormToken[], at: number, end: number, match: Int32Array): number {
  if (at + 1 < end && isWord(tokens[at], 'WITH') && isPunct(tokens[at + 1], '(')) {
    const close = match[at + 1]
    return close >= 0 ? close + 1 : end
  }
  if (at < end && isPunct(tokens[at], '(') && isLegacyTsqlTableHint(tokens, at, end, match)) {
    return match[at] + 1
  }
  return at
}

/** Skips one temporal expression after `FOR SYSTEM_TIME AS OF` / `FROM` / `BETWEEN`, stopping before a table alias or clause end. */
function skipTemporalExpr(tokens: readonly NormToken[], at: number, end: number, match: Int32Array): number {
  let i = at
  const skipAtom = (): boolean => {
    if (i >= end) return false
    if (isPunct(tokens[i], '+', '-')) i++
    if (i >= end) return false
    if (isWord(tokens[i], 'INTERVAL')) {
      i++
      if (i < end && (tokens[i].kind === 'number' || tokens[i].kind === 'string' || isIdent(tokens[i]) || tokens[i].kind === 'variable')) i++
      if (i < end && tokens[i].kind === 'word') i++
      return true
    }
    if (isPunct(tokens[i], '(')) {
      const close = match[i]
      i = close >= 0 && close < end ? close + 1 : end
      return true
    }
    if (tokens[i].kind === 'string' || tokens[i].kind === 'number' || tokens[i].kind === 'variable') {
      i++
      return true
    }
    if (isIdent(tokens[i])) {
      i++
      while (i < end && isPunct(tokens[i], '.') && i + 1 < end && isIdent(tokens[i + 1])) i += 2
      if (i < end && isPunct(tokens[i], '(')) {
        const close = match[i]
        i = close >= 0 && close < end ? close + 1 : end
      } else if (i < end && tokens[i].kind === 'string') {
        // Typed temporal literal (e.g. BigQuery `TIMESTAMP '2026-01-01 00:00:00 UTC'`, `DATETIME '...'`, `DATE '...'`).
        i++
      }
      return true
    }
    return false
  }
  if (!skipAtom()) return at
  while (i < end && (isPunct(tokens[i], '+', '-', '*', '/') || (isPunct(tokens[i], '|') && i + 1 < end && isPunct(tokens[i + 1], '|')))) {
    if (isPunct(tokens[i], '|')) i += 2
    else i++
    if (!skipAtom()) break
  }
  return i
}

/** Skips `FOR SYSTEM_TIME ...` (both SQL Server & BigQuery), T-SQL table hints, `TABLESAMPLE ...`, and flags `PIVOT`/`UNPIVOT`. */
const PIVOT_PREV_DISALLOWED_WORDS = new Set([
  'ON', 'AND', 'OR', 'NOT', 'WHEN', 'THEN', 'ELSE', 'CASE', 'IN', 'IS', 'LIKE', 'BETWEEN',
  'EXISTS', 'HAVING', 'WHERE', 'SELECT', 'SET', 'VALUES', 'RETURN', 'AS', 'BY',
  'FROM', 'JOIN', 'USING', 'CROSS', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'APPLY', 'NATURAL'
])

/** Returns true only when `tokens[at]` is a relational `PIVOT`/`UNPIVOT` operator (not a column, alias, or function call). */
function isPivotOperatorAt(tokens: readonly NormToken[], at: number, end: number): boolean {
  if (at <= 0 || at >= end || !isWord(tokens[at], 'PIVOT', 'UNPIVOT')) return false
  const prev = tokens[at - 1]
  if (prev.kind === 'punctuation' && prev.text !== ')') return false
  if (prev.kind === 'word' && PIVOT_PREV_DISALLOWED_WORDS.has(prev.upper)) return false
  if (at + 1 >= end) return false
  if (isPunct(tokens[at + 1], '(')) return true
  return tokens[at].upper === 'UNPIVOT'
    && at + 3 < end
    && isWord(tokens[at + 1], 'INCLUDE', 'EXCLUDE')
    && isWord(tokens[at + 2], 'NULLS')
    && isPunct(tokens[at + 3], '(')
}

/** Token-aware check for whether a BigQuery SQL slice contains a relational `PIVOT`/`UNPIVOT` table operator. */
export function hasBigQueryPivotOperator(sql: string): boolean {
  if (!/pivot/i.test(sql)) return false
  const tokens = tokenizeForDialect(sql, 'bigquery')
  for (let i = 1; i < tokens.length; i++) {
    if (isPivotOperatorAt(tokens, i, tokens.length)) return true
  }
  return false
}

function skipTableSuffixes(
  tokens: readonly NormToken[],
  at: number,
  end: number,
  match: Int32Array,
  dialect: ExpandStarDialect
): { readonly next: number; readonly pivoted: boolean } {
  let i = at
  let pivoted = false
  while (i < end) {
    if (dialect === 'sqlserver') {
      const afterHint = isTableHint(tokens, i, end, match)
      if (afterHint !== i) { i = afterHint; continue }
    }
    if (isPivotOperatorAt(tokens, i, end)) {
      const isUnpivot = tokens[i].upper === 'UNPIVOT'
      pivoted = true
      i++
      // BigQuery supports `UNPIVOT INCLUDE NULLS (...)` / `UNPIVOT EXCLUDE NULLS (...)`.
      if (isUnpivot && i + 1 < end && isWord(tokens[i], 'INCLUDE', 'EXCLUDE') && isWord(tokens[i + 1], 'NULLS')) {
        i += 2
      }
      if (i < end && isPunct(tokens[i], '(')) {
        const close = match[i]
        i = close >= 0 && close < end ? close + 1 : end
      }
      // Continue consuming chained `PIVOT`/`UNPIVOT` suffixes; otherwise stop so the caller can read an optional `[AS] pivotAlias`.
      if (isPivotOperatorAt(tokens, i, end)) continue
      break
    }
    if (isWord(tokens[i], 'TABLESAMPLE')) {
      i++
      let caseDepth = 0
      while (i < end && !joinWord(tokens, i, dialect) && !isPunct(tokens[i], ',', ')') && !isWord(tokens[i], 'ON', 'USING')
        && !isPivotOperatorAt(tokens, i, end)
        && !isFromClauseEnd(tokens, i, end, dialect, caseDepth)) {
        if (isPunct(tokens[i], '(')) { i = match[i] >= 0 ? match[i] + 1 : end; continue }
        if (isWord(tokens[i], 'CASE')) caseDepth++
        else if (caseDepth > 0 && isWord(tokens[i], 'END')) caseDepth--
        i++
      }
      continue
    }
    if (isForSystemTime(tokens, i, end)) {
      i += 2
      if (i < end && isWord(tokens[i], 'ALL')) { i++; continue }
      if (i < end && isWord(tokens[i], 'CONTAINED')) {
        i++
        if (i < end && isWord(tokens[i], 'IN')) i++
        if (i < end && isPunct(tokens[i], '(')) i = match[i] >= 0 && match[i] < end ? match[i] + 1 : end
        continue
      }
      if (i + 1 < end && isWord(tokens[i], 'AS') && isWord(tokens[i + 1], 'OF')) {
        i = skipTemporalExpr(tokens, i + 2, end, match)
        continue
      }
      if (i < end && isWord(tokens[i], 'FROM')) {
        i = skipTemporalExpr(tokens, i + 1, end, match)
        if (i < end && isWord(tokens[i], 'TO')) i = skipTemporalExpr(tokens, i + 1, end, match)
        continue
      }
      if (i < end && isWord(tokens[i], 'BETWEEN')) {
        i = skipTemporalExpr(tokens, i + 1, end, match)
        if (i < end && isWord(tokens[i], 'AND')) i = skipTemporalExpr(tokens, i + 1, end, match)
        continue
      }
      continue
    }
    break
  }
  return { next: i, pivoted }
}

/** Parses `WITH [RECURSIVE] cte1 [(col1, col2)] AS (...), cte2 AS (...)` at the start of a range in O(N) time & memory. */
function parseWithCtes(
  sql: string,
  tokens: readonly NormToken[],
  match: Int32Array,
  from: number,
  end: number,
  dialect: ExpandStarDialect,
  outerCtes: CteScope,
  databaseOverride: string | undefined,
  collectedStars: StarTarget[],
  depth: number
): { readonly ctes: CteScope; readonly next: number } {
  if (depth > MAX_PARSE_DEPTH) return { ctes: outerCtes, next: from }
  let i = from
  if (!isWord(tokens[i], 'WITH')) return { ctes: outerCtes, next: from }
  i++
  const recursive = dialect === 'bigquery' && i < end && isWord(tokens[i], 'RECURSIVE')
  if (recursive) i++

  const frameEntries = new Map<string, { readonly cte: ParsedCte; readonly order: number }>()
  const bodies: { entry: ParsedCte, start: number, end: number, position: number }[] = []
  let order = 0

  while (i < end) {
    if (!isIdent(tokens[i])) break
    const cteName = tokens[i].parts[0]
    i++
    let explicitColumns: string[] | undefined
    if (i < end && isPunct(tokens[i], '(')) {
      const close = match[i]
      if (close < 0 || close >= end) break
      explicitColumns = []
      for (let k = i + 1; k < close; k++) {
        if (isIdent(tokens[k])) explicitColumns.push(tokens[k].parts[tokens[k].parts.length - 1] ?? tokens[k].text)
      }
      i = close + 1
    }
    if (i >= end || !isWord(tokens[i], 'AS')) break
    i++
    // BigQuery/PostgreSQL optional `NOT MATERIALIZED` / `MATERIALIZED`
    if (i < end && isWord(tokens[i], 'NOT')) i++
    if (i < end && isWord(tokens[i], 'MATERIALIZED')) i++
    if (i >= end || !isPunct(tokens[i], '(')) break
    const bodyOpen = i
    const bodyClose = match[bodyOpen]
    if (bodyClose < 0 || bodyClose >= end) break
    const key = cteKey(outerCtes, cteName)
    const previous = frameEntries.get(key)
    const cteEntry: ParsedCte = { name: cteName, explicitColumns, ambiguous: !!previous }
    const cteOrder = order++
    // A colliding declaration must still shadow physical tables from the first
    // occurrence onward, including in the bodies between the two declarations.
    frameEntries.set(key, { cte: cteEntry, order: previous?.order ?? cteOrder })
    bodies.push({ entry: cteEntry, start: bodyOpen + 1, end: bodyClose, position: cteOrder })
    i = bodyClose + 1
    if (i < end && isPunct(tokens[i], ',')) { i++; continue }
    break
  }
  const finalScope: CteScope = order > 0 ? { ...outerCtes, parent: outerCtes, entries: frameEntries, visibleUpTo: order - 1 } : outerCtes
  // Register the entire frame before binding any body. Only GoogleSQL WITH RECURSIVE
  // can see later siblings. The column resolver checks for cycles by declaration identity.
  for (const { entry, start, end: stop, position } of bodies) {
    const visible = recursive ? finalScope : { ...finalScope, visibleUpTo: position }
    entry.bodyBlock = parseQueryRange(sql, tokens, match, start, stop, dialect, visible, databaseOverride, collectedStars, depth + 1, entry)
  }
  return { ctes: finalScope, next: order > 0 ? i : from }
}

// SELECT lists and REPLACE lists share comma rules, including ARRAY<STRUCT<...>>[...].
function googleSqlNesting(tokens: readonly NormToken[], at: number, closing: string[]): boolean {
  const t = tokens[at]
  if (isPunct(t, '(')) closing.push(')')
  else if (isPunct(t, '[')) closing.push(']')
  else if (isPunct(t, '<') && isWord(tokens[at - 1], 'ARRAY', 'STRUCT', 'RANGE') &&
    !isPunct(tokens[at - 2], '.')) closing.push('>')
  else if (isPunct(t, ')', ']') || isPunct(t, '>') && closing.at(-1) === '>') {
    if (closing.pop() !== t.text) return false
  }
  return closing.length <= MAX_PARSE_DEPTH && !isPunct(t, ';')
}

/** Parses BigQuery `EXCEPT (c1, c2)` and `REPLACE (expr AS c1, ...)` clauses immediately after `*`. */
function parseBigQueryStarModifiers(
  sql: string,
  tokens: readonly NormToken[],
  match: Int32Array,
  from: number,
  itemEnd: number
): { readonly exceptColumns: string[]; readonly replaceItems: StarReplaceItem[]; readonly invalidModifiers?: boolean; readonly next: number; readonly endOffset: number } {
  const exceptColumns: string[] = []
  const replaceItems: StarReplaceItem[] = []
  const used = new Set<string>()
  let i = from
  let endOffset = tokens[from - 1].end
  const invalid = () => ({ exceptColumns: [], replaceItems: [], invalidModifiers: true,
    next: itemEnd, endOffset: tokens[itemEnd - 1].end })

  while (i < itemEnd) {
    const replace = isWord(tokens[i], 'REPLACE')
    const open = i + 1, close = match[open]
    if (replaceItems.length || !replace && (!isWord(tokens[i], 'EXCEPT') || exceptColumns.length) ||
      open >= itemEnd || !isPunct(tokens[open], '(') || close <= open + 1 || close >= itemEnd) return invalid()

    // A comma separates items only outside calls, arrays and type arguments. Reject the whole
    // modifier on any unaccounted-for part, so a partial parse can never delete an expression.
    const closing: string[] = []
    let start = open + 1
    for (let k = start; k <= close; k++) {
      const t = tokens[k]
      if (k !== close) {
        if (!googleSqlNesting(tokens, k, closing)) return invalid()
        if (closing.length) continue
        if (isWord(t, 'AS') && (!replace || !isIdent(tokens[k + 1]) ||
          !(k + 2 === close || isPunct(tokens[k + 2], ',')))) return invalid()
        if (!isPunct(t, ',')) continue
      }
      if (closing.length || (replace ? k < start + 3 || !isWord(tokens[k - 2], 'AS') : k !== start + 1)) return invalid()
      const target = tokens[k - 1]
      if (!isIdent(target) || target.parts.length !== 1 || target.text.includes('\\')) return invalid()
      const name = target.parts[0], key = name.toLowerCase()
      if (!name || used.has(key)) return invalid()
      used.add(key)
      if (replace) {
        // Exclude comments before AS so a trailing line comment cannot swallow the new alias.
        const expressionSpan = { start: tokens[start].start, end: tokens[k - 3].end }
        replaceItems.push({ expression: sql.slice(expressionSpan.start, expressionSpan.end), alias: name, expressionSpan })
      } else exceptColumns.push(name)
      start = k + 1
    }
    endOffset = tokens[close].end
    i = close + 1
  }
  return { exceptColumns, replaceItems, next: i, endOffset }
}

/** Parses one comma-separated SELECT item: either a `*` / `q.*` wildcard or a named/aliased column. */
function parseSelectItem(
  sql: string,
  tokens: readonly NormToken[],
  match: Int32Array,
  start: number,
  end: number,
  dialect: ExpandStarDialect,
  ctes: CteScope,
  databaseOverride: string | undefined,
  collectedStars: StarTarget[],
  depth: number
): ParsedSelectItem {
  if (depth > MAX_PARSE_DEPTH) return { kind: 'column' }
  // Always scan nested parenthesized subqueries inside expressions (e.g. `SELECT a, (SELECT * FROM items)`).
  let interval = false
  for (let k = start; k < end; k++) {
    if (dialect === 'bigquery' && isWord(tokens[k], 'INTERVAL')) interval = true
    if (isPunct(tokens[k], '(')) {
      const close = match[k]
      if (close > k && close < end) {
        const isExists = k > start && isWord(tokens[k - 1], 'EXISTS')
        parseQueryRange(sql, tokens, match, k + 1, close, dialect, ctes, databaseOverride, collectedStars, depth + 1, undefined, isExists)
        k = close
      }
    }
  }

  if (start >= end) return { kind: 'column' }

  // Case 1: unqualified `*` (with optional BigQuery `EXCEPT`/`REPLACE`).
  if (isPunct(tokens[start], '*')) {
    if (dialect === 'bigquery') {
      const mods = parseBigQueryStarModifiers(sql, tokens, match, start + 1, end)
      if (mods.next === end) {
        return {
          kind: 'star',
          span: { start: tokens[start].start, end: mods.endOffset },
          ...mods.invalidModifiers ? { invalidModifiers: true } : {},
          exceptColumns: mods.exceptColumns,
          replaceItems: mods.replaceItems
        }
      }
    } else if (start + 1 === end) {
      return {
        kind: 'star',
        span: { start: tokens[start].start, end: tokens[start].end },
        exceptColumns: [],
        replaceItems: []
      }
    }
  }

  // Case 2: qualified `qualifier.*` (with optional BigQuery `EXCEPT`/`REPLACE`).
  const qualified = readMultipartName(tokens, start, end, dialect)
  if (qualified && qualified.next + 1 < end && isPunct(tokens[qualified.next], '.') && isPunct(tokens[qualified.next + 1], '*')) {
    const starIdx = qualified.next + 1
    if (dialect === 'bigquery') {
      const mods = parseBigQueryStarModifiers(sql, tokens, match, starIdx + 1, end)
      if (mods.next === end) {
        return {
          kind: 'star',
          span: { start: qualified.startOffset, end: mods.endOffset },
          ...mods.invalidModifiers ? { invalidModifiers: true } : {},
          qualifier: qualified.parts,
          qualifierRaw: sql.slice(qualified.startOffset, qualified.endOffset),
          exceptColumns: mods.exceptColumns,
          replaceItems: mods.replaceItems
        }
      }
    } else if (starIdx + 1 === end) {
      return {
        kind: 'star',
        span: { start: qualified.startOffset, end: tokens[starIdx].end },
        qualifier: qualified.parts,
        qualifierRaw: sql.slice(qualified.startOffset, qualified.endOffset),
        exceptColumns: [],
        replaceItems: []
      }
    }
  }

  // A quoted output alias is one name. Never reinterpret a path suffix or an escape as that name.
  const last = tokens[end - 1]
  if (dialect === 'bigquery' && last.kind === 'quoted' && (last.parts.length !== 1 || last.text.includes('\\'))) return { kind: 'column' }

  // Otherwise infer column name for CTE / derived table shape resolution.
  // T-SQL `alias = expr`
  if (dialect === 'sqlserver' && start + 1 < end && isPunct(tokens[start + 1], '=')) {
    const token = tokens[start]
    if (start + 2 >= end) return { kind: 'column' }
    if (token.kind === 'word' || token.kind === 'quoted') return { kind: 'column', name: token.parts[0] }
    // In SELECT 'alias' = t.column, the rightmost identifier belongs to the input.
    // Only accept complete string tokens whose alias survives the unknown database code page.
    if (token.kind === 'string' && token.text.length <= 259) {
      const unicode = token.text[0].toUpperCase() === 'N'
      const quoted = unicode ? token.text.slice(1) : token.text
      const content = quoted.slice(1, -1)
      const name = content.replaceAll("''", "'")
      if (quoted[0] === "'" && quoted.at(-1) === "'" && !content.replaceAll("''", '').includes("'") &&
        name.length > 0 && name.length <= 128 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(name) &&
        (unicode || /^[\x20-\x7e]+$/.test(name))) return { kind: 'column', name }
    }
    return { kind: 'column' }
  }
  // Trailing `AS alias`
  if (end - start >= 2 && isWord(tokens[end - 2], 'AS') && isIdent(tokens[end - 1])) {
    const tok = tokens[end - 1]
    return { kind: 'column', name: tok.parts[tok.parts.length - 1] ?? tok.text }
  }
  // Trailing implicit alias `expr alias` (not after `.`, operator, or keyword)
  if (end - start >= 2 && isAliasToken(tokens[end - 1], dialect)) {
    const prev = tokens[end - 2]
    const prevEndsValue = prev.kind === 'word' || prev.kind === 'quoted' || prev.kind === 'string' || prev.kind === 'number' ||
      prev.kind === 'variable' || isPunct(prev, ')') || dialect === 'bigquery' && isPunct(prev, ']')
    // Date parts are ordinary identifiers outside INTERVAL. A final DAY in
    // INTERVAL 1 DAY or YEAR TO MONTH is part of the expression, never its alias.
    if (interval && isWord(last, 'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MILLISECOND', 'MICROSECOND'))
      return { kind: 'column' }
    if (prevEndsValue && !(dialect === 'sqlserver' && (isWord(prev, 'COLLATE', 'FOR') ||
      isWord(prev, 'ZONE') && end - start >= 4 && isWord(tokens[end - 3], 'TIME') && isWord(tokens[end - 4], 'AT'))) &&
      !isWord(prev, 'OVER') &&
      !isWord(prev, 'CASE', 'WHEN', 'THEN', 'ELSE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'LIKE', 'BETWEEN', 'AS')) {
      const tok = tokens[end - 1]
      return { kind: 'column', name: tok.parts[tok.parts.length - 1] ?? tok.text }
    }
  }
  // Plain or dotted column reference `col` or `t.col` (excluding bare SQL literals & niladic functions).
  if (isIdent(tokens[end - 1]) && (end - start === 1 || isPunct(tokens[end - 2], '.'))) {
    for (let i = start; i < end; i++) {
      if ((i - start) % 2 ? !isPunct(tokens[i], '.') : !isIdent(tokens[i])) return { kind: 'column' }
    }
    const tok = tokens[end - 1]
    if (end - start === 1 && tok.kind === 'word' && BARE_NON_COLUMN_KEYWORDS.has(tok.upper)) {
      return { kind: 'column' }
    }
    return { kind: 'column', name: tok.parts[tok.parts.length - 1] ?? tok.text }
  }
  return { kind: 'column' }
}

/** Parses the `FROM` clause of a `SELECT` block to extract table, CTE, derived-table sources, and `JOIN ... USING` clauses. */
function parseFromClause(
  sql: string,
  tokens: readonly NormToken[],
  match: Int32Array,
  fromStart: number,
  fromEnd: number,
  dialect: ExpandStarDialect,
  ctes: CteScope,
  databaseOverride: string | undefined,
  collectedStars: StarTarget[],
  depth: number,
  initialSourceCount = 0
): { readonly sources: StarFromSource[]; readonly usingJoins: StarUsingJoin[] } {
  const sources: StarFromSource[] = []
  const usingJoins: StarUsingJoin[] = []
  // Returning an empty list would let a parent join publish its other side alone.
  if (depth > MAX_PARSE_DEPTH) throw joinBudgetExceeded
  let ranges = withRanges(ctes, sources)
  let i = fromStart
  let commaItemStart = 0
  let joinOperandStart = 0
  let inQualifiedJoinOperand = false
  let delayedJoin = false

  const collapsePivotedSources = (alias?: string, fallbackRef?: string) => {
    const collapseFrom = inQualifiedJoinOperand ? joinOperandStart : commaItemStart
    sources.splice(collapseFrom, sources.length - collapseFrom, {
      kind: 'other',
      alias,
      refName: alias ?? fallbackRef,
      unindexableReason: PIVOT_UNINDEXABLE_REASON
    })
    ranges = withRanges(ctes, sources)
    const dropFrom = initialSourceCount + collapseFrom
    for (let u = usingJoins.length - 1; u >= 0; u--) {
      if (usingJoins[u].sourceIndices.some(idx => idx >= dropFrom)) {
        usingJoins.splice(u, 1)
      }
    }
  }

  const skipJoinCondition = () => {
    let caseDepth = 0
    while (i < fromEnd) {
      if (isPunct(tokens[i], '(')) {
        const close = match[i]
        if (close > i && close < fromEnd) {
          const isExists = i > fromStart && isWord(tokens[i - 1], 'EXISTS')
          parseQueryRange(sql, tokens, match, i + 1, close, dialect, ranges, databaseOverride, collectedStars, depth + 1, undefined, isExists)
          i = close + 1
          continue
        }
        i = fromEnd
        break
      }
      if (isWord(tokens[i], 'CASE')) { caseDepth++; i++; continue }
      if (caseDepth > 0 && isWord(tokens[i], 'END')) { caseDepth--; i++; continue }
      if (caseDepth === 0 && (
        isPunct(tokens[i], ',')
        || dialect === 'bigquery' && isWord(tokens[i], 'USING')
        || joinWord(tokens, i, dialect) || joinHint(tokens, i, fromEnd, dialect)
        || isPivotOperatorAt(tokens, i, fromEnd)
        || isFromClauseEnd(tokens, i, fromEnd, dialect, 0)
      )) break
      i++
    }
  }

  while (i < fromEnd) {
    // Skip commas and join keywords between table sources.
    if (isPunct(tokens[i], ',')) {
      commaItemStart = sources.length
      joinOperandStart = sources.length
      inQualifiedJoinOperand = false
      i++
      continue
    }
    if (joinWord(tokens, i, dialect) || joinHint(tokens, i, fromEnd, dialect)) {
      let sawCrossOrNaturalOrApply = false
      let sawJoin = false
      while (i < fromEnd) {
        const upper = tokens[i].upper
        if (joinWord(tokens, i, dialect)) {
          if (upper === 'CROSS' || upper === 'NATURAL' || upper === 'APPLY') sawCrossOrNaturalOrApply = true
          if (upper === 'JOIN' || upper === 'STRAIGHT_JOIN') sawJoin = true
          i++
          continue
        }
        if (joinHint(tokens, i, fromEnd, dialect)) {
          i++
          continue
        }
        break
      }
      // With consecutive JOINs the next USING can bind a right subtree instead of the left prefix.
      if (inQualifiedJoinOperand) delayedJoin = true
      if (sawJoin && !sawCrossOrNaturalOrApply) {
        joinOperandStart = sources.length
        inQualifiedJoinOperand = true
      } else {
        joinOperandStart = commaItemStart
        inQualifiedJoinOperand = false
      }
      continue
    }
    if (isWord(tokens[i], 'ON')) {
      inQualifiedJoinOperand = false
      joinOperandStart = commaItemStart
      i++
      skipJoinCondition()
      continue
    }
    if (dialect === 'bigquery' && isWord(tokens[i], 'USING')) {
      const rightStart = initialSourceCount + joinOperandStart
      const totalSources = initialSourceCount + sources.length
      let valid = inQualifiedJoinOperand && !delayedJoin && rightStart > 0 && rightStart < totalSources
      inQualifiedJoinOperand = false
      joinOperandStart = commaItemStart
      i++
      if (i < fromEnd && isPunct(tokens[i], '(')) {
        const close = match[i]
        if (close > i && close < fromEnd) {
          const cols: string[] = []
          for (let k = i + 1; k < close; k++) {
            if ((k - i) % 2 === 0) {
              if (!isPunct(tokens[k], ',')) valid = false
            } else if (isAliasToken(tokens[k], dialect)) cols.push(tokens[k].parts[0])
            else valid = false
          }
          valid &&= cols.length > 0 && (close - i) % 2 === 0
          chargeJoin(ctes, totalSources * cols.length)
          usingJoins.push({
            columns: cols, rightStart,
            sourceIndices: valid ? Array.from({ length: totalSources }, (_, idx) => idx) : []
          })
          i = close + 1
          continue
        }
      }
      usingJoins.push({ columns: [], sourceIndices: [] })
      skipJoinCondition()
      continue
    }
    if (isPivotOperatorAt(tokens, i, fromEnd)) {
      const suf = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
      i = suf.next
      const pivotAlias = readOptionalAlias(tokens, i, fromEnd, dialect)
      if (pivotAlias) i = pivotAlias.next
      collapsePivotedSources(pivotAlias?.alias)
      continue
    }
    if (isFromClauseEnd(tokens, i, fromEnd, dialect, 0)) break

    // Derived table, VALUES constructor, or parenthesized join: `(...) [AS] alias`
    if (isPunct(tokens[i], '(')) {
      const open = i
      const close = match[open]
      if (close < 0 || close >= fromEnd) break
      // A FROM-first pipe is a query too. Its outer alias must not be looked
      // up as a physical table, even if we cannot prove the final shape.
      let body = open + 1
      while (body < close && isPunct(tokens[body], '(') && match[body] === close - (body - open)) body++
      const firstInner = tokens[body]
      if (isWord(firstInner, 'SELECT', 'WITH') || dialect === 'bigquery' && isWord(firstInner, 'FROM')) {
        const innerBlock = parseQueryRange(sql, tokens, match, open + 1, close, dialect, ctes, databaseOverride, collectedStars, depth + 1)
        const suf1 = skipTableSuffixes(tokens, close + 1, fromEnd, match, dialect)
        i = suf1.next
        let aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
        let explicitColumns: string[] | undefined
        if (aliasRead) {
          i = aliasRead.next
          if (!suf1.pivoted && i < fromEnd && isPunct(tokens[i], '(')) {
            const colClose = match[i]
            if (colClose > i && colClose < fromEnd) {
              explicitColumns = []
              for (let c = i + 1; c < colClose; c++) {
                if (isIdent(tokens[c])) explicitColumns.push(tokens[c].parts[tokens[c].parts.length - 1] ?? tokens[c].text)
              }
              i = colClose + 1
            }
          }
        }
        const suf2 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
        i = suf2.next
        if (suf2.pivoted) {
          const pivotAlias = readOptionalAlias(tokens, i, fromEnd, dialect)
          if (pivotAlias) { aliasRead = pivotAlias; i = pivotAlias.next }
        }
        if (suf1.pivoted || suf2.pivoted) {
          collapsePivotedSources(aliasRead?.alias)
        } else {
          sources.push({
            kind: 'derived',
            span: { start: tokens[open].start, end: tokens[i - 1].end },
            alias: aliasRead?.alias,
            refName: aliasRead?.alias,
            explicitColumns,
            selectBlock: innerBlock
          })
        }
      } else if (isWord(firstInner, 'VALUES')) {
        const suf1 = skipTableSuffixes(tokens, close + 1, fromEnd, match, dialect)
        i = suf1.next
        const aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
        let explicitColumns: string[] | undefined
        if (aliasRead) {
          i = aliasRead.next
          if (i < fromEnd && isPunct(tokens[i], '(')) {
            const colClose = match[i]
            if (colClose > i && colClose < fromEnd) {
              explicitColumns = []
              for (let c = i + 1; c < colClose; c++) {
                if (isIdent(tokens[c])) explicitColumns.push(tokens[c].parts[tokens[c].parts.length - 1] ?? tokens[c].text)
              }
              i = colClose + 1
            }
          }
        }
        const suf2 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
        i = suf2.next
        if (suf1.pivoted || suf2.pivoted) {
          const pivotAlias = suf2.pivoted ? readOptionalAlias(tokens, i, fromEnd, dialect) : undefined
          if (pivotAlias) i = pivotAlias.next
          collapsePivotedSources(pivotAlias?.alias ?? aliasRead?.alias)
        } else if (explicitColumns?.length) {
          sources.push({
            kind: 'derived', span: { start: tokens[open].start, end: tokens[i - 1].end },
            alias: aliasRead?.alias, refName: aliasRead?.alias, explicitColumns,
            ...dialect === 'sqlserver' && { values: true as const }
          })
        } else {
          sources.push({
            kind: 'other',
            alias: aliasRead?.alias,
            refName: aliasRead?.alias,
            unindexableReason: 'VALUES table constructors without explicit column aliases cannot be expanded from the catalog index.'
          })
        }
      } else {
        // Parenthesized join `(a JOIN b ON ...)` or `(a JOIN b USING (...))`
        const baseIdx = initialSourceCount + sources.length
        const nested = parseFromClause(sql, tokens, match, open + 1, close, dialect, ranges, databaseOverride, collectedStars, depth + 1, 0)
        for (const source of nested.sources) sources.push(source)
        for (const uj of nested.usingJoins) {
          chargeJoin(ctes, uj.sourceIndices.length)
          usingJoins.push({ ...uj, sourceIndices: uj.sourceIndices.map(idx => idx + baseIdx),
            rightStart: uj.rightStart === undefined ? undefined : uj.rightStart + baseIdx })
        }
        const suf = skipTableSuffixes(tokens, close + 1, fromEnd, match, dialect)
        i = suf.next
        if (suf.pivoted) {
          const pivotAlias = readOptionalAlias(tokens, i, fromEnd, dialect)
          if (pivotAlias) i = pivotAlias.next
          // Collapse all sources in this FROM list into an opaque pivoted source so both `*` and `x.*` fail closed.
          collapsePivotedSources(pivotAlias?.alias)
        }
      }
      continue
    }

    // BigQuery `UNNEST(...) [AS alias] [WITH OFFSET [AS off]]`
    if (dialect === 'bigquery' && isWord(tokens[i], 'UNNEST') && i + 1 < fromEnd && isPunct(tokens[i + 1], '(')) {
      const close = match[i + 1]
      i = close >= 0 && close < fromEnd ? close + 1 : fromEnd
      const aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
      if (aliasRead) i = aliasRead.next
      i = skipOffset(tokens, i, fromEnd)
      sources.push({
        kind: 'other',
        alias: aliasRead?.alias,
        refName: aliasRead?.alias,
        unindexableReason: 'UNNEST expressions cannot be expanded from the catalog index.'
      })
      continue
    }

    // T-SQL table variable `FROM @t [AS alias]`
    if (dialect === 'sqlserver' && tokens[i].kind === 'variable') {
      const varName = tokens[i].text
      i++
      const suf1 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
      i = suf1.next
      const aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
      if (aliasRead) i = aliasRead.next
      const suf2 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
      i = suf2.next
      if (suf1.pivoted || suf2.pivoted) {
        const pivotAlias = suf2.pivoted ? readOptionalAlias(tokens, i, fromEnd, dialect) : undefined
        if (pivotAlias) i = pivotAlias.next
        collapsePivotedSources(pivotAlias?.alias ?? aliasRead?.alias, varName)
        continue
      }
      sources.push({
        kind: 'other',
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? varName,
        unindexableReason: `Table variable '${varName}' is session-scoped and cannot be expanded from the catalog index.`
      })
      continue
    }

    // Named table, view, CTE, or table-valued function.
    const nameToken = tokens[i]
    const nameRead = readMultipartName(tokens, i, fromEnd, dialect, true)
    if (!nameRead) { i++; continue }
    // `dataset.table` explicitly spells a table path. o.items or `o`.items can read an
    // earlier range, even if a persistent table with those same path segments exists.
    const implicit = dialect === 'bigquery' && isPunct(tokens[i + 1], '.') &&
      ranges.hasRange?.(nameToken.parts[0].toLowerCase())
    const dottedCte = dialect === 'bigquery' && nameToken.kind === 'quoted' && nameRead.next === i + 1 &&
      nameRead.parts.length > 1 && lookupCte(ctes, nameToken.parts[0])
    const span = { start: tokens[i].start, end: tokens[nameRead.next - 1].end }
    i = nameRead.next

    // Table-valued function call `dbo.MyTvf(...)` or `OPENJSON(...)` (excluding legacy T-SQL `(NOLOCK)` table hints).
    if (i < fromEnd && isPunct(tokens[i], '(') && !(dialect === 'sqlserver' && isLegacyTsqlTableHint(tokens, i, fromEnd, match))) {
      const close = match[i]
      if (close > i && close < fromEnd) {
        parseQueryRange(sql, tokens, match, i + 1, close, dialect, ctes, databaseOverride, collectedStars, depth + 1)
        i = close + 1
      } else {
        i = fromEnd
      }
      const suf = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
      i = suf.next
      const aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
      if (aliasRead) i = aliasRead.next
      const suf2 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
      i = suf2.next
      const tvfLeaf = nameRead.parts[nameRead.parts.length - 1]
      if (suf.pivoted || suf2.pivoted) {
        const pivotAlias = suf2.pivoted ? readOptionalAlias(tokens, i, fromEnd, dialect) : undefined
        if (pivotAlias) i = pivotAlias.next
        collapsePivotedSources(pivotAlias?.alias ?? aliasRead?.alias, tvfLeaf)
        continue
      }
      sources.push({
        kind: 'other',
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? tvfLeaf,
        unindexableReason: `Table-valued function '${nameRead.parts.join('.')}' cannot be expanded from the catalog index.`
      })
      continue
    }

    const suf1 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
    i = suf1.next
    let aliasRead = readOptionalAlias(tokens, i, fromEnd, dialect)
    if (aliasRead) i = aliasRead.next
    const suf2 = skipTableSuffixes(tokens, i, fromEnd, match, dialect)
    i = suf2.next
    if (suf2.pivoted) {
      const pivotAlias = readOptionalAlias(tokens, i, fromEnd, dialect)
      if (pivotAlias) { aliasRead = pivotAlias; i = pivotAlias.next }
    }
    if (dialect === 'bigquery') i = skipOffset(tokens, i, fromEnd)

    const leaf = nameRead.parts[nameRead.parts.length - 1]
    const parts = ctes.google ? ctes.google.tableParts(nameRead.parts, nameToken.start) : nameRead.parts
    if (suf1.pivoted || suf2.pivoted) {
      collapsePivotedSources(aliasRead?.alias, leaf)
    } else if (dialect === 'sqlserver' && nameRead.parts.length === 1 && leaf.startsWith('#')) {
      sources.push({
        kind: 'other',
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? leaf,
        unindexableReason: `Temporary table '${leaf}' is session-scoped and cannot be expanded from the catalog index.`
      })
    } else if (nameRead.parts.length === 1 && lookupCte(ctes, leaf)) {
      sources.push({
        kind: 'cte', span,
        cteName: leaf,
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? leaf
      })
    } else if (implicit || dottedCte || !parts) {
      sources.push({
        kind: 'other', span,
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? leaf,
        unindexableReason: 'Cannot verify the GoogleSQL table path in this scope. Expand manually.'
      })
    } else {
      sources.push({
        kind: 'object', span,
        parts,
        alias: aliasRead?.alias,
        refName: aliasRead?.alias ?? leaf,
        ...databaseOverride ? { databaseOverride } : {}
      })
    }
  }

  return { sources, usingJoins }
}

/** Skips `ALL`, `DISTINCT`, `TOP ...`, and BigQuery `AS STRUCT` / `AS VALUE` immediately after `SELECT`. */
function skipSelectModifiers(tokens: readonly NormToken[], from: number, end: number, match: Int32Array, dialect: ExpandStarDialect): number {
  let i = from
  while (i < end) {
    if (isWord(tokens[i], 'ALL', 'DISTINCT')) { i++; continue }
    if (dialect === 'bigquery' && isWord(tokens[i], 'AS') && i + 1 < end && isWord(tokens[i + 1], 'STRUCT', 'VALUE')) {
      i += 2
      continue
    }
    if (dialect === 'sqlserver' && isWord(tokens[i], 'TOP')) {
      i++
      if (i < end && isPunct(tokens[i], '(')) {
        const close = match[i]
        i = close >= 0 && close < end ? close + 1 : end
      } else if (i < end) {
        i++
      }
      if (i < end && isWord(tokens[i], 'PERCENT')) i++
      if (i + 1 < end && isWord(tokens[i], 'WITH') && isWord(tokens[i + 1], 'TIES')) i += 2
      continue
    }
    break
  }
  return i
}

/** Parses one query range (which may start with `WITH`, contain `SELECT`, BigQuery `|>` pipe stages, set ops, and subqueries). */
function parseQueryRange(
  sql: string,
  tokens: readonly NormToken[],
  match: Int32Array,
  from: number,
  end: number,
  dialect: ExpandStarDialect,
  outerCtes: CteScope,
  databaseOverride: string | undefined,
  collectedStars: StarTarget[],
  depth = 0,
  definingCte?: ParsedCte,
  inExistsSubquery = false
): ParsedSelectBlock | undefined {
  if (depth > MAX_PARSE_DEPTH) return undefined
  let i = from
  if (i >= end) return undefined

  let ctes: CteScope = outerCtes
  let firstBlock: ParsedSelectBlock | undefined
  let unknownOutput = false
  let pipeSources: StarFromSource[] | undefined
  let pipeUsingJoins: StarUsingJoin[] | undefined

  const skipPipeStage = (startAt: number): number => {
    const inputs = withRanges(ctes, pipeSources ?? [])
    let k = startAt
    while (k < end) {
      if (isPipeOp(tokens, k, end, dialect) || SET_OP_WORDS.has(tokens[k].upper)) break
      if (isPunct(tokens[k], '(')) {
        const close = match[k]
        if (close > k && close < end) {
          const isExists = k > startAt && isWord(tokens[k - 1], 'EXISTS')
          parseQueryRange(sql, tokens, match, k + 1, close, dialect, inputs, databaseOverride, collectedStars, depth + 1, undefined, isExists)
          k = close + 1
          continue
        }
        return end
      }
      k++
    }
    return k
  }

  while (i < end) {
    if (isPunct(tokens[i], '(')) {
      const close = match[i]
      if (close > i && close < end) {
        const isExists = (i > from && isWord(tokens[i - 1], 'EXISTS'))
          || (inExistsSubquery && i === from && close === end - 1)
        const inner = parseQueryRange(sql, tokens, match, i + 1, close, dialect, ctes, databaseOverride, collectedStars, depth + 1, undefined, isExists)
        if (!firstBlock && inner) firstBlock = inner
        i = close + 1
        continue
      }
      break
    }

    // Recognize `WITH` CTEs anywhere in a statement (e.g. `CREATE OR REPLACE VIEW v AS WITH cte AS (...) SELECT *`).
    if (isWord(tokens[i], 'WITH') && i + 1 < end && isIdent(tokens[i + 1])) {
      const parsed = parseWithCtes(sql, tokens, match, i, end, dialect, ctes, databaseOverride, collectedStars, depth)
      if (parsed.next > i + 1) {
        ctes = parsed.ctes
        i = parsed.next
        continue
      }
    }

    // BigQuery pipe syntax starting with `FROM tbl |> ...`
    if (dialect === 'bigquery' && isWord(tokens[i], 'FROM')) {
      let pipeFromEnd = end
      let caseDepth = 0
      for (let k = i + 1; k < end; k++) {
        if (isPunct(tokens[k], '(')) { k = match[k] >= 0 && match[k] < end ? match[k] : end; continue }
        if (isWord(tokens[k], 'CASE')) { caseDepth++; continue }
        if (caseDepth > 0 && isWord(tokens[k], 'END')) { caseDepth--; continue }
        if (isFromClauseEnd(tokens, k, end, dialect, caseDepth)) { pipeFromEnd = k; break }
      }
      const parsedFrom = parseFromClause(sql, tokens, match, i + 1, pipeFromEnd, dialect, ctes, databaseOverride, collectedStars, depth + 1)
      pipeSources = parsedFrom.sources
      pipeUsingJoins = parsedFrom.usingJoins
      i = pipeFromEnd
      continue
    }

    // BigQuery pipe operator `|>`
    if (isPipeOp(tokens, i, end, dialect)) {
      i += 2
      if (i >= end) break
      // An outer query cannot assume that the first SELECT still describes the final pipe result.
      if (firstBlock && !isWord(tokens[i], 'WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'TABLESAMPLE', 'ASSERT', 'AS')) unknownOutput = true
      if (isWord(tokens[i], 'SELECT')) continue
      if (isWord(tokens[i], 'WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'TABLESAMPLE', 'ASSERT')) {
        i = skipPipeStage(i + 1)
        continue
      }
      if (JOIN_START_WORDS.has(tokens[i].upper)) {
        // An unsupported pipe stage can change the entire left row. A later JOIN
        // cannot restore that shape from its right input, even after an alias.
        if (!pipeSources?.length) {
          i = skipPipeStage(i + 1)
          continue
        }
        let joinEnd = end
        let caseDepth = 0
        for (let k = i; k < end; k++) {
          if (isPunct(tokens[k], '(')) { k = match[k] >= 0 && match[k] < end ? match[k] : end; continue }
          if (isWord(tokens[k], 'CASE')) { caseDepth++; continue }
          if (caseDepth > 0 && isWord(tokens[k], 'END')) { caseDepth--; continue }
          if (isFromClauseEnd(tokens, k, end, dialect, caseDepth)) { joinEnd = k; break }
        }
        const existingCount = pipeSources.length
        const joined = parseFromClause(sql, tokens, match, i, joinEnd, dialect, withRanges(ctes, pipeSources),
          databaseOverride, collectedStars, depth + 1, existingCount)
        chargeJoin(ctes, existingCount + joined.sources.length + (pipeUsingJoins?.length ?? 0) + joined.usingJoins.length)
        pipeSources = [...pipeSources, ...joined.sources]
        pipeUsingJoins = [...(pipeUsingJoins ?? []), ...joined.usingJoins]
        i = joinEnd
        continue
      }
      if (isWord(tokens[i], 'AS') && i + 1 < end && isIdent(tokens[i + 1])) {
        const aliasTok = tokens[i + 1]
        const alias = aliasTok.parts[0]
        if (pipeSources?.length === 1) {
          pipeSources = [{ ...pipeSources[0], alias, refName: alias }]
        } else if (pipeSources?.length) {
          // AS now exposes one range. Keep its name for correlated references,
          // but neither the previous aliases nor a guessed combined projection.
          pipeSources = [{ kind: 'other', alias, refName: alias, unindexableReason: 'Unverified pipe result.' }]
          pipeUsingJoins = undefined
        }
        i += 2
        continue
      }
      i = skipPipeStage(i + 1)
      // Later stages can refer to ranges we can no longer enumerate.
      ctes = { ...ctes, hasRange: () => true }
      pipeSources = undefined
      pipeUsingJoins = undefined
      continue
    }

    if (!isWord(tokens[i], 'SELECT')) {
      // A name-based set can reorder, drop or add columns to the first branch.
      if (firstBlock && dialect === 'bigquery' && (isWord(tokens[i], 'CORRESPONDING') ||
        isWord(tokens[i], 'BY') && i + 1 < end && isWord(tokens[i + 1], 'NAME'))) unknownOutput = true
      if (SET_OP_WORDS.has(tokens[i].upper)) { pipeSources = undefined; pipeUsingJoins = undefined }
      i++
      continue
    }

    const selectIdx = i
    const listStart = skipSelectModifiers(tokens, selectIdx + 1, end, match, dialect)
    // SELECT AS VALUE discards the single output's alias and can expose STRUCT fields instead.
    const valueTable = dialect === 'bigquery' && listStart >= selectIdx + 3 && isWord(tokens[listStart - 1], 'VALUE')

    // Find end of SELECT list and boundaries of FROM and the full SELECT block (tracking CASE...END depth).
    let listEnd = end
    let fromIdx = -1
    let fromEnd = end
    let blockEnd = end

    let listCaseDepth = 0
    for (let k = listStart; k < end; k++) {
      if (isPunct(tokens[k], '(')) {
        const close = match[k]
        k = close >= 0 && close < end ? close : end
        continue
      }
      if (isWord(tokens[k], 'CASE')) { listCaseDepth++; continue }
      if (listCaseDepth > 0 && isWord(tokens[k], 'END')) { listCaseDepth--; continue }
      // BigQuery `* EXCEPT (col1, col2)` is a star modifier, not a set operator!
      if (listCaseDepth === 0 && dialect === 'bigquery' && isWord(tokens[k], 'EXCEPT') && k + 1 < end && isPunct(tokens[k + 1], '(')
        && !isWord(tokens[k + 2], 'SELECT', 'WITH')) {
        const close = match[k + 1]
        k = close >= 0 && close < end ? close : end
        continue
      }
      if (isSelectListEnd(tokens, k, end, dialect, listCaseDepth)) {
        listEnd = k
        if (isWord(tokens[k], 'FROM')) fromIdx = k
        break
      }
    }

    // Locate `FROM` even if T-SQL `SELECT * INTO #tmp FROM ...` appears between SELECT list and FROM.
    if (fromIdx < 0 && listEnd < end && isWord(tokens[listEnd], 'INTO')) {
      let intoCaseDepth = 0
      for (let k = listEnd + 1; k < end; k++) {
        if (isPunct(tokens[k], '(')) { k = match[k] >= 0 && match[k] < end ? match[k] : end; continue }
        if (isWord(tokens[k], 'CASE')) { intoCaseDepth++; continue }
        if (intoCaseDepth > 0 && isWord(tokens[k], 'END')) { intoCaseDepth--; continue }
        if (intoCaseDepth === 0 && isWord(tokens[k], 'FROM')) { fromIdx = k; break }
        if (isFromClauseEnd(tokens, k, end, dialect, intoCaseDepth)) break
      }
    }

    // Locate end of FROM clause and end of this SELECT branch (stopping at top-level set ops, pipes, or T-SQL statement boundaries).
    let scanAfter = fromIdx >= 0 ? fromIdx + 1 : listEnd
    if (fromIdx >= 0) {
      let fromCaseDepth = 0
      for (let k = fromIdx + 1; k < end; k++) {
        if (isPunct(tokens[k], '(')) { k = match[k] >= 0 && match[k] < end ? match[k] : end; continue }
        if (isWord(tokens[k], 'CASE')) { fromCaseDepth++; continue }
        if (fromCaseDepth > 0 && isWord(tokens[k], 'END')) { fromCaseDepth--; continue }
        if (isFromClauseEnd(tokens, k, end, dialect, fromCaseDepth)) { fromEnd = k; break }
      }
      scanAfter = fromEnd
    }

    const parsedFrom = fromIdx >= 0
      ? parseFromClause(sql, tokens, match, fromIdx + 1, fromEnd, dialect, ctes, databaseOverride, collectedStars, depth + 1)
      : (dialect === 'bigquery' && pipeSources?.length ? { sources: pipeSources, usingJoins: pipeUsingJoins ?? [] } : { sources: [], usingJoins: [] })
    const sources = parsedFrom.sources
    const usingJoins = parsedFrom.usingJoins
    const expressionScope = withRanges(ctes, sources)

    let tailCaseDepth = 0
    for (let k = scanAfter; k < end; k++) {
      if (isPunct(tokens[k], '(')) {
        const close = match[k]
        if (close > k && close < end) {
          // Scan subqueries inside WHERE / HAVING / QUALIFY / ORDER BY.
          const isExists = k > scanAfter && isWord(tokens[k - 1], 'EXISTS')
          parseQueryRange(sql, tokens, match, k + 1, close, dialect, expressionScope, databaseOverride, collectedStars, depth + 1, undefined, isExists)
          k = close
          continue
        }
        break
      }
      if (isWord(tokens[k], 'CASE')) { tailCaseDepth++; continue }
      if (tailCaseDepth > 0 && isWord(tokens[k], 'END')) { tailCaseDepth--; continue }
      if (isBlockEnd(tokens, k, end, dialect, tailCaseDepth)) {
        blockEnd = k
        break
      }
    }

    // Split SELECT list into top-level comma-separated items.
    const selectItems: ParsedSelectItem[] = []
    const closing: string[] = []
    let itemStart = listStart
    for (let k = listStart; k < listEnd; k++) {
      if (dialect === 'bigquery') {
        if (!googleSqlNesting(tokens, k, closing)) {
          // Do not let a malformed nested projection expose a named prefix to an outer wildcard.
          closing.push('invalid')
          break
        }
        if (closing.length) continue
      } else if (isPunct(tokens[k], '(')) { k = match[k] >= 0 && match[k] < listEnd ? match[k] : listEnd; continue }
      if (isPunct(tokens[k], ',')) {
        selectItems.push(parseSelectItem(sql, tokens, match, itemStart, k, dialect, expressionScope, databaseOverride, collectedStars, depth + 1))
        itemStart = k + 1
      }
    }
    if (closing.length) {
      selectItems.length = 0
      selectItems.push({ kind: 'column' })
    } else if (itemStart < listEnd) {
      selectItems.push(parseSelectItem(sql, tokens, match, itemStart, listEnd, dialect, expressionScope, databaseOverride, collectedStars, depth + 1))
    }

    const blockStartOffset = tokens[selectIdx].start
    const blockEndOffset = blockEnd > selectIdx ? tokens[blockEnd - 1].end : tokens[selectIdx].end
    const selectClauseEndOffset = listEnd > selectIdx ? tokens[listEnd - 1].end : tokens[selectIdx].end
    const block: ParsedSelectBlock = {
      blockSpan: { start: blockStartOffset, end: blockEndOffset },
      selectClauseSpan: { start: blockStartOffset, end: selectClauseEndOffset },
      sources,
      ...usingJoins.length > 0 ? { usingJoins } : {},
      selectItems: valueTable ? [{ kind: 'column' }] : selectItems,
      cteScope: ctes
    }
    if (!firstBlock) {
      firstBlock = block
      if (definingCte && !definingCte.bodyBlock) definingCte.bodyBlock = block
    }

    for (const item of selectItems) {
      if (item.kind !== 'star') continue
      const label = item.qualifierRaw ? `${item.qualifierRaw}.*` : '*'
      collectedStars.push({
        span: item.span,
        .../[\w#$@\u0080-\uffff]/.test(sql.charAt(item.span.start - 1)) ? { spaceBefore: true } : {},
        .../[\w#$@\u0080-\uffff]/.test(sql.charAt(item.span.end)) ? { spaceAfter: true } : {},
        selectClauseSpan: block.selectClauseSpan,
        blockSpan: block.blockSpan,
        qualifier: item.qualifier,
        label,
        exceptColumns: item.exceptColumns,
        replaceItems: item.replaceItems,
        ...item.invalidModifiers ? { invalidModifiers: true } : {},
        sources,
        block,
        ...inExistsSubquery ? { inExists: true } : {}
      })
    }

    if (blockEnd < end && isPipeOp(tokens, blockEnd, end, dialect)) {
      const passthroughStar = !valueTable && selectItems.length === 1
        && selectItems[0].kind === 'star'
        && !selectItems[0].qualifier && !selectItems[0].invalidModifiers
        && selectItems[0].exceptColumns.length === 0
        && selectItems[0].replaceItems.length === 0
      if (passthroughStar) chargeJoin(ctes, sources.length + usingJoins.length)
      pipeSources = passthroughStar ? [...sources] : [{ kind: 'derived', selectBlock: block }]
      pipeUsingJoins = passthroughStar ? [...usingJoins] : undefined
      i = blockEnd
    } else if (blockEnd < end && SET_OP_WORDS.has(tokens[blockEnd].upper)) {
      pipeSources = undefined
      pipeUsingJoins = undefined
      i = blockEnd + 1
    } else if (blockEnd < end) {
      if (dialect === 'sqlserver') ctes = outerCtes
      pipeSources = undefined
      pipeUsingJoins = undefined
      i = blockEnd > selectIdx ? blockEnd : selectIdx + 1
    } else {
      i = end
    }
  }

  return unknownOutput ? undefined : firstBlock
}

/** Finds every `SELECT *` / `SELECT qualifier.*` target in `sql` (reused by QOL-23 BigQuery cost-hygiene). */
export function findStarsInQuery(sql: string, dialect: ExpandStarDialect, hints?: BigQueryHintOverrides): StarTarget[] {
  if (!sql || !sql.includes('*')) return []
  const tokens = tokenizeForDialect(sql, dialect)
  if (!tokens.length) return []
  const statements = splitStatements(tokens, dialect)
  const scope = dialect === 'bigquery' ? googleScriptScope(tokens, sql, hints) : EMPTY_CTE_SCOPE
  const stars: StarTarget[] = []
  for (const stmt of statements) {
    scope.google?.beginStatement(stmt.tokens[0].start)
    // An unsupported escape can spell an otherwise unrelated CTE or alias. Never strip it.
    if (!stmt.tokens.some(t => t.text === '*') || stmt.tokens.some(t => t.unknownName)) continue
    const match = buildParenMap(stmt.tokens)
    const before = stars.length
    if (scope.google) scope.google.joinBudget = Math.min(65_536, stmt.tokens.length * 16)
    try {
      parseQueryRange(sql, stmt.tokens, match, 0, stmt.tokens.length, dialect, scope, stmt.databaseOverride, stars, 0)
    } catch (error) {
      if (error !== joinBudgetExceeded) throw error
      stars.length = before
    }
  }
  return stars
}

/**
 * Matches a pre-parsed `StarTarget` list against `[startOffset, endOffset]` without re-lexing `sql`.
 */
export function matchStarAtRange(
  sql: string,
  stars: readonly StarTarget[],
  startOffset: number,
  endOffset = startOffset,
  options: { readonly matchEnclosingSelect?: boolean } = {}
): StarTarget | undefined {
  if (!stars.length) return undefined
  const lo = Math.min(startOffset, endOffset)
  const hi = Math.max(startOffset, endOffset)

  // 1. Direct intersection / adjacency with a specific star expression (innermost first).
  const direct = stars
    .filter(star => star.span.start <= hi && lo <= star.span.end)
    .sort((a, b) => (a.span.end - a.span.start) - (b.span.end - b.span.start))
  if (direct.length) return direct[0]

  if (options.matchEnclosingSelect === false) return undefined

  // 2. Inside the enclosing `SELECT ...` clause (e.g. caret on `SELECT` keyword or on the same line as `*`).
  const inSelectClause = stars
    .filter(star => star.selectClauseSpan.start <= lo && hi <= star.selectClauseSpan.end)
    .sort((a, b) => {
      const blockDiff = (a.blockSpan.end - a.blockSpan.start) - (b.blockSpan.end - b.blockSpan.start)
      if (blockDiff !== 0) return blockDiff
      return Math.abs(a.span.start - lo) - Math.abs(b.span.start - lo)
    })
  if (inSelectClause.length) return inSelectClause[0]

  // 3. Same single line inside the enclosing `SELECT` block (e.g. caret at end of `SELECT * FROM dbo.Orders|`).
  const sameLine = stars
    .filter(star => {
      if (lo < star.blockSpan.start || hi > star.blockSpan.end) return false
      const betweenStart = Math.min(star.span.end, lo)
      const betweenEnd = Math.max(star.span.start, hi)
      return !/[\r\n]/.test(sql.slice(betweenStart, betweenEnd))
    })
    .sort((a, b) => (a.blockSpan.end - a.blockSpan.start) - (b.blockSpan.end - b.blockSpan.start))
  return sameLine[0]
}

/**
 * Detects the `SELECT *` / `SELECT t.*` target at a given cursor offset or selection range.
 * Prefers a star whose span intersects `[startOffset, endOffset]`, then (when `matchEnclosingSelect` is true)
 * falls back to the innermost enclosing `SELECT` clause containing a star on the caret's line or SELECT list.
 */
export function findStarAtRange(
  sql: string,
  dialect: ExpandStarDialect,
  startOffset: number,
  endOffset = startOffset,
  options: { readonly matchEnclosingSelect?: boolean } = {}
): StarTarget | undefined {
  return matchStarAtRange(sql, findStarsInQuery(sql, dialect), startOffset, endOffset, options)
}

// ── Lookup path & column resolution ──

function isValidLookupPath(path: readonly string[]): boolean {
  return path.length >= 1
    && path.length <= languageLookupLimits.segments
    && path.every(seg => seg.length >= 1 && seg.length <= languageLookupLimits.segmentChars)
}

function effectiveTsqlDefaultSchema(
  source: Extract<StarFromSource, { kind: 'object' }>,
  defaults: ExpandStarDefaults
): string | undefined {
  if (!defaults.defaultSchema) return undefined
  if (source.parts.length === 3) {
    return source.parts[0] === defaults.database ? defaults.defaultSchema : undefined
  }
  if (source.databaseOverride
    && (!defaults.database || source.databaseOverride !== defaults.database)) {
    return undefined
  }
  return defaults.defaultSchema
}

/** Returns candidate lookup paths in SQL Server resolution order (default schema -> dbo when known, else wildcard '*'). */
function objectLookupPaths(
  source: Extract<StarFromSource, { kind: 'object' }>,
  dialect: ExpandStarDialect,
  defaults: ExpandStarDefaults
): readonly (readonly string[])[] {
  const parts = source.parts
  const candidates: (readonly string[])[] = []
  if (dialect === 'bigquery') {
    if (parts.length === 3) candidates.push(parts)
    else if (parts.length === 2 && defaults.project) candidates.push([defaults.project, parts[0], parts[1]])
    else if (parts.length === 1 && defaults.project && defaults.dataset) candidates.push([defaults.project, defaults.dataset, parts[0]])
  } else {
    const db = source.databaseOverride || defaults.database
    const defSchema = effectiveTsqlDefaultSchema(source, defaults)
    // The lookup protocol reserves '*' in the schema segment for an omitted schema.
    // Neither a quoted [*] nor an actual default of '*' can use that sentinel.
    if ((parts.at(-2) || defSchema) === '*') return []
    if (parts.length === 3) {
      if (parts[0] && parts[2]) {
        if (parts[1]) {
          candidates.push([parts[0], parts[1], parts[2]])
        } else {
          // `db..table`: try default schema only if same DB, else wildcard.
          if (defSchema) {
            candidates.push([parts[0], defSchema, parts[2]])
            if (defSchema.toLowerCase() !== 'dbo') candidates.push([parts[0], 'dbo', parts[2]])
          } else {
            candidates.push([parts[0], '*', parts[2]])
          }
        }
      }
    } else if (parts.length === 2) {
      if (db && parts[1]) {
        if (parts[0]) candidates.push([db, parts[0], parts[1]])
        else if (defSchema) {
          candidates.push([db, defSchema, parts[1]])
          if (defSchema.toLowerCase() !== 'dbo') candidates.push([db, 'dbo', parts[1]])
        } else {
          candidates.push([db, '*', parts[1]])
        }
      }
    } else if (parts.length === 1) {
      if (db && parts[0]) {
        if (defSchema) {
          candidates.push([db, defSchema, parts[0]])
          if (defSchema.toLowerCase() !== 'dbo') candidates.push([db, 'dbo', parts[0]])
        } else {
          candidates.push([db, '*', parts[0]])
        }
      }
    }
  }
  return candidates.filter(isValidLookupPath)
}

/** Keep the requested spelling and segment boundaries even when SQL Server resolves another case. */
export const starPathKey = (path: readonly string[]) => JSON.stringify(path)
const pathKey = starPathKey

export function matchesStarPath(path: readonly string[], answer: LanguageLookupAnswer, dialect: ExpandStarDialect): boolean {
  if (path.length !== 3 || answer.path.length !== 3 || answer.object?.name !== answer.path[2]) return false
  const original = answer.object.requestPath
  if (original) return dialect === 'sqlserver' && !answer.object.ambiguous && original.length === 3 &&
    path.every((part, i) => part === original[i])
  return path.every((part, i) => part === answer.path[i] || dialect === 'sqlserver' && i === 1 && part === '*')
}

function matchesQualifier(source: StarFromSource, qualifier: readonly string[], dialect: ExpandStarDialect, sourceCount: number): boolean {
  // Preserve the Quick Fix for explicit table paths, but never steal a field path
  // rooted at a range variable or at a possible column of another input.
  if (dialect === 'bigquery' && qualifier.length > 1 &&
    (sourceCount !== 1 || source.refName?.toLowerCase() === qualifier[0].toLowerCase())) return false
  if (qualifier.length === 1) {
    const name = source.alias ?? source.refName
    return name === qualifier[0] || dialect === 'bigquery' && name?.toLowerCase() === qualifier[0].toLowerCase()
  }
  if (source.kind === 'object' && !source.alias && qualifier.length <= source.parts.length) {
    const tail = source.parts.slice(source.parts.length - qualifier.length)
    return tail.every((part, idx) => {
      // T-SQL `db..table` omits schema (`''`), which matches an explicit schema qualifier like `dbo.table.*`.
      if (part === '' && idx < tail.length - 1) return true
      return part === qualifier[idx] || dialect === 'bigquery' && part.toLowerCase() === qualifier[idx].toLowerCase()
    })
  }
  return false
}

function fieldPathCollision(dialect: ExpandStarDialect, qualifier: readonly string[] | undefined, columns: readonly string[]): boolean {
  if (dialect !== 'bigquery' || !qualifier || qualifier.length < 2) return false
  const root = qualifier[0].toLowerCase()
  return columns.some(name => name.toLowerCase() === root)
}

function objectSourceDedupKey(source: Extract<StarFromSource, { kind: 'object' }>): string {
  return JSON.stringify([source.databaseOverride, source.parts])
}

/**
 * Collects catalog object sources needed to resolve `sources` in level-order (BFS) so every
 * reachable CTE is visited at most once at its exact shallowest depth (preventing DFS depth poisoning
 * while staying strictly O(V + E) and bounded by `MAX_CTE_DEPTH` and `MAX_COLLECT_OBJECT_STEPS`).
 */
function collectNeededObjectSources(
  sources: readonly StarFromSource[],
  cteScope: CteScope,
  out: Extract<StarFromSource, { kind: 'object' }>[],
  maxSteps = MAX_COLLECT_OBJECT_STEPS
): 'budget' | 'using' | undefined {
  const visitedCtes = new Set<ParsedCte>()
  const seenObjects = new Set<string>()
  let steps = 0
  const queue: Array<{ sources: readonly StarFromSource[]; cteScope: CteScope; depth: number; aliases?: ReadonlySet<string> }> = [
    { sources, cteScope, depth: 0 }
  ]
  for (let head = 0; head < queue.length; head++) {
    const { sources: curSources, cteScope: curScope, depth, aliases } = queue[head]
    if (depth > MAX_CTE_DEPTH) break
    if (steps >= maxSteps) return 'budget'
    for (const source of curSources) {
      if (++steps > maxSteps) return 'budget'
      if (aliases && (!source.refName || !aliases.has(source.refName.toLowerCase()))) continue
      let block: ParsedSelectBlock
      if (source.kind === 'object') {
        const objKey = objectSourceDedupKey(source)
        if (!seenObjects.has(objKey)) {
          seenObjects.add(objKey)
          out.push(source)
        }
        continue
      } else if (source.kind === 'cte') {
        if (depth >= MAX_CTE_DEPTH) continue
        const cte = lookupCte(curScope, source.cteName)
        if (!cte || cte.ambiguous || !curScope.google && cte.name !== source.cteName || cte.explicitColumns?.length || !cte.bodyBlock) continue
        if (visitedCtes.has(cte)) continue
        visitedCtes.add(cte)
        block = cte.bodyBlock
      } else if (source.kind === 'derived') {
        if (depth >= MAX_CTE_DEPTH) continue
        if (source.explicitColumns?.length || !source.selectBlock) continue
        block = source.selectBlock
      } else continue

      // A qualified star only depends on its own source. An unrelated join cannot
      // invalidate its order and must not trigger a catalog lookup.
      const names = new Set<string>()
      let all = false
      for (const item of block.selectItems) {
        if (item.kind !== 'star') continue
        if (!item.qualifier) {
          if (nonPrefixUsing(block)) return 'using'
          all = true
          break
        }
        if (item.qualifier.length === 1) names.add(item.qualifier[0].toLowerCase())
        else all = true
      }
      if (all || names.size) queue.push({ sources: block.sources, cteScope: block.cteScope, depth: depth + 1, aliases: all ? undefined : names })
    }
  }
}

async function batchedLookupPaths(
  uniquePaths: ReadonlyMap<string, readonly string[]>,
  dialect: ExpandStarDialect,
  lookup: IndexLookup,
  includeDetails: boolean
): Promise<Map<string, LanguageLookupAnswer> | undefined> {
  const answersByKey = new Map<string, LanguageLookupAnswer>()
  const allKeys = [...uniquePaths.keys()]
  const batchSize = Math.max(1, languageLookupLimits.requests)
  for (let offset = 0; offset < allKeys.length; offset += batchSize) {
    const batchKeys = allKeys.slice(offset, offset + batchSize)
    const requests: LanguageLookupPath[] = batchKeys.map(key => {
      const path = uniquePaths.get(key)!
      return includeDetails && dialect === 'sqlserver'
        ? { path: [...path], limit: languageLookupLimits.items, details: true }
        : { path: [...path], limit: languageLookupLimits.items }
    })
    const answers = await lookup(requests).catch(() => undefined)
    if (!answers || answers.length !== requests.length ||
      answers.some((answer, i) => answer.object && !matchesStarPath(requests[i].path, answer, dialect))) return undefined
    batchKeys.forEach((key, index) => {
      const answer = answers[index]
      if (answer) answersByKey.set(key, answer)
    })
  }
  return answersByKey
}

function columnDetailMarkers(detail: string | undefined): readonly string[] {
  return detail ? detail.split(' · ').map(part => part.trim().toUpperCase()) : []
}

function extractColumnsFromAnswer(
  answer: LanguageLookupAnswer,
  dialect: ExpandStarDialect
): { readonly columns: string[]; readonly hasColumnSet: boolean } {
  const cols: string[] = []
  const seen = new Set<string>()
  for (const item of answer.items) {
    if (dialect === 'sqlserver') {
      if (item.kind !== 'column') continue
      const markers = columnDetailMarkers(item.detail)
      if (markers.includes('COLUMN_SET')) return { columns: [], hasColumnSet: true }
      // SQL Server SELECT * omits HIDDEN columns (e.g. temporal GENERATED ALWAYS AS ROW START/END HIDDEN).
      if (markers.includes('HIDDEN')) continue
      // SQL Server case-sensitive collations allow columns that differ only in case (`[id]` and `[ID]`).
      if (seen.has(item.name)) continue
      seen.add(item.name)
      cols.push(item.name)
    } else {
      if (item.kind !== 'bqColumn' && item.kind !== 'column') continue
      // BigQuery SELECT * emits top-level columns only (never nested STRUCT `a.b` fields or pseudo-columns).
      if (item.name.includes('.') || BIGQUERY_PSEUDO_COLUMNS.has(item.name.toLowerCase())) continue
      const lower = item.name.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      cols.push(item.name)
    }
  }
  return { columns: cols, hasColumnSet: false }
}

type UnresolvedReason = 'loading' | 'absent' | 'noColumns' | 'unindexed' | 'truncated' | 'ambiguous' | 'columnSet' | 'visibility' | 'budgetExceeded'

interface ExpansionBudget {
  readonly maxColumns: number
  readonly maxChars: number
  readonly maxWorkColumns: number
  readonly separatorLength: number
  workColumns: number
  sourceVisits: number
  exceeded: boolean
  exceededReason?: 'columns' | 'chars' | 'work'
  exceededColumns?: number
}

interface ResolvedSourceColumns {
  readonly columns?: readonly string[]
  readonly unresolvedReason?: UnresolvedReason
  readonly detailMessage?: string
  readonly depthExceeded?: boolean
  readonly cycleHit?: boolean
  readonly subtreeHeight?: number
}

// The flat coalescing plan moves every USING key to the front. A nested join
// on the right would instead leave earlier sources ahead of its keys.
function nonPrefixUsing(block: ParsedSelectBlock): boolean {
  return block.usingJoins?.some(join => join.sourceIndices[0] !== 0) ?? false
}

const invalidUsing = 'Each JOIN ... USING key must identify one column on each side and remain unambiguous.'

function buildUsingCoalescePlan(
  usingJoins: readonly StarUsingJoin[],
  columnsPerSource: readonly (readonly string[])[]
): ReadonlyMap<string, string> | undefined {
  // Outermost JOIN ... USING puts its coalesced columns first in GoogleSQL.
  const keys = new Map<string, string>()
  const counts = new Map<string, number>()
  for (let u = usingJoins.length - 1; u >= 0; u--) {
    for (const name of usingJoins[u].columns) keys.set(name.toLowerCase(), name)
  }

  // Count each input once, preserving its leftmost spelling. A proven earlier
  // coalescence contributes exactly one key to a later join's left side.
  let next = 0
  const includeUntil = (end: number) => {
    while (next < end) {
      for (const column of columnsPerSource[next++]) {
        const key = column.toLowerCase()
        if (!keys.has(key)) continue
        const count = counts.get(key) ?? 0
        if (!count) keys.set(key, column)
        counts.set(key, count + 1)
      }
    }
  }
  for (const { columns, rightStart, sourceIndices } of usingJoins) {
    if (rightStart === undefined || rightStart < next || rightStart < 1 || rightStart >= sourceIndices.length ||
      sourceIndices.length > columnsPerSource.length || sourceIndices.some((source, index) => source !== index)) return
    includeUntil(rightStart)
    for (const name of columns) if (counts.get(name.toLowerCase()) !== 1) return
    includeUntil(sourceIndices.length)
    for (const name of columns) {
      const key = name.toLowerCase()
      if (counts.get(key) !== 2) return
      counts.set(key, 1)
    }
  }
  // A following ON/CROSS input must not shadow the unqualified result.
  includeUntil(columnsPerSource.length)
  for (const count of counts.values()) if (count !== 1) return
  return keys
}

function resolveBlockColumns(
  block: ParsedSelectBlock,
  dialect: ExpandStarDialect,
  defaults: ExpandStarDefaults,
  answersByKey: ReadonlyMap<string, LanguageLookupAnswer>,
  seenCtes: ReadonlySet<ParsedCte>,
  depth: number,
  budget: ExpansionBudget,
  cteMemo?: Map<ParsedCte, ResolvedSourceColumns>
): ResolvedSourceColumns {
  if (depth > MAX_CTE_DEPTH) {
    return {
      unresolvedReason: 'unindexed',
      depthExceeded: true,
      detailMessage: `CTE/subquery nesting exceeds the ${MAX_CTE_DEPTH}-level expansion limit.`
    }
  }
  if (budget.exceeded) return { unresolvedReason: 'budgetExceeded' }
  // A nested SELECT can repeat a short qualified star against a long list of
  // inputs. Bound source matching separately from the emitted column count.
  let stars = 0
  for (const item of block.selectItems) if (item.kind === 'star') stars++
  budget.sourceVisits += stars * block.sources.length
  if (budget.sourceVisits > budget.maxWorkColumns) {
    budget.exceeded = true
    budget.exceededReason = 'work'
    return { unresolvedReason: 'budgetExceeded' }
  }
  if (stars && collidingAliases(block.sources)) return { unresolvedReason: 'ambiguous' }
  if (nonPrefixUsing(block) && block.selectItems.some(item => item.kind === 'star' && !item.qualifier))
    return { unresolvedReason: 'ambiguous' }

  // Pure single-source pass-through (`SELECT * FROM src` / `SELECT t.* FROM src t` with no EXCEPT/USING):
  // share the child column array directly without re-charging pass-through levels against `workColumns`.
  if (
    block.selectItems.length === 1
    && block.selectItems[0].kind === 'star'
    && !block.selectItems[0].invalidModifiers && block.selectItems[0].replaceItems.length === 0
    && block.selectItems[0].exceptColumns.length === 0
    && !(!block.selectItems[0].qualifier && block.usingJoins?.length)
  ) {
    const item = block.selectItems[0]
    const matching = item.qualifier
      ? block.sources.filter(src => matchesQualifier(src, item.qualifier!, dialect, block.sources.length))
      : block.sources
    if (matching.length === 1) {
      const resolved = resolveSourceColumns(matching[0], block.cteScope, dialect, defaults, answersByKey, seenCtes, depth, budget, cteMemo)
      if (!resolved.columns) return resolved
      if (fieldPathCollision(dialect, item.qualifier, resolved.columns)) return { unresolvedReason: 'ambiguous' }
      if (resolved.columns.length > budget.maxColumns) {
        budget.exceeded = true
        budget.exceededReason = 'columns'
        budget.exceededColumns = resolved.columns.length
        return { unresolvedReason: 'budgetExceeded' }
      }
      return { columns: resolved.columns, subtreeHeight: resolved.subtreeHeight ?? 0 }
    }
  }

  const out: string[] = []
  let maxChildHeight = 0
  let estimatedChars = 0
  const pushCol = (col: string): boolean => {
    if (out.length + 1 > budget.maxColumns) {
      budget.exceeded = true
      budget.exceededReason = 'columns'
      budget.exceededColumns = out.length + 1
      return false
    }
    budget.workColumns++
    if (budget.workColumns > budget.maxWorkColumns) {
      budget.exceeded = true
      budget.exceededReason = 'work'
      return false
    }
    estimatedChars += col.length + (out.length > 0 ? budget.separatorLength : 0)
    if (estimatedChars > budget.maxChars) {
      budget.exceeded = true
      budget.exceededReason = 'chars'
      return false
    }
    out.push(col)
    return true
  }

  for (const item of block.selectItems) {
    if (item.kind === 'column') {
      if (!item.name) return { unresolvedReason: 'unindexed' }
      if (!pushCol(item.name)) return { unresolvedReason: 'budgetExceeded' }
      continue
    }
    const matching = item.qualifier
      ? block.sources.filter(src => matchesQualifier(src, item.qualifier!, dialect, block.sources.length))
      : block.sources
    if (!matching.length) return { unresolvedReason: 'absent' }
    if (item.invalidModifiers || item.qualifier && matching.length !== 1) return { unresolvedReason: 'ambiguous' }
    const first = out.length
    const exceptSet = new Set(item.exceptColumns.map(name => name.toLowerCase()))
    const unmatchedExclusions = new Set(exceptSet)
    const usingJoins = !item.qualifier ? block.usingJoins : undefined
    const resolvedList: (readonly string[])[] = []
    let blockColsSoFar = out.length
    for (const src of matching) {
      // Depth is charged once per CTE/derived entry inside `resolveSourceColumns`, not doubled here.
      const resolved = resolveSourceColumns(src, block.cteScope, dialect, defaults, answersByKey, seenCtes, depth, budget, cteMemo)
      if (!resolved.columns) return resolved
      if (fieldPathCollision(dialect, item.qualifier, resolved.columns)) return { unresolvedReason: 'ambiguous' }
      maxChildHeight = Math.max(maxChildHeight, resolved.subtreeHeight ?? 0)
      resolvedList.push(resolved.columns)
      blockColsSoFar += resolved.columns.length
      // Filtering and coalescing must inspect each input even for memoized CTEs.
      // Charge the scan before folding names, including columns that never reach pushCol.
      if (usingJoins?.length || exceptSet.size) budget.workColumns += resolved.columns.length
      else if (blockColsSoFar > budget.maxColumns) {
        budget.exceeded = true
        budget.exceededReason = 'columns'
        budget.exceededColumns = blockColsSoFar
        return { unresolvedReason: 'budgetExceeded' }
      }
      if (budget.workColumns > budget.maxWorkColumns) {
        budget.exceeded = true
        budget.exceededReason = 'work'
        return { unresolvedReason: 'budgetExceeded' }
      }
      if (unmatchedExclusions.size) for (const name of resolved.columns) unmatchedExclusions.delete(name.toLowerCase())
    }
    const usingKeys = usingJoins?.length ? buildUsingCoalescePlan(usingJoins, resolvedList) : undefined
    if (usingJoins?.length && !usingKeys) return { unresolvedReason: 'ambiguous', detailMessage: invalidUsing }
    if (usingKeys) for (const [key, column] of usingKeys) {
      if (!exceptSet.has(key) && !pushCol(column)) return { unresolvedReason: 'budgetExceeded' }
    }
    for (const cols of resolvedList) {
      for (const col of cols) {
        const low = col.toLowerCase()
        if (usingKeys?.has(low) || exceptSet.has(low)) continue
        if (!pushCol(col)) return { unresolvedReason: 'budgetExceeded' }
      }
    }
    if (unmatchedExclusions.size || item.replaceItems.length &&
      !uniqueReplacements(item.replaceItems, out.slice(first))) return { unresolvedReason: 'ambiguous' }
  }
  return out.length ? { columns: out, subtreeHeight: maxChildHeight } : { unresolvedReason: 'noColumns' }
}

function resolveSourceColumns(
  source: StarFromSource,
  cteScope: CteScope,
  dialect: ExpandStarDialect,
  defaults: ExpandStarDefaults,
  answersByKey: ReadonlyMap<string, LanguageLookupAnswer>,
  seenCtes: ReadonlySet<ParsedCte> = new Set<ParsedCte>(),
  depth = 0,
  budget?: ExpansionBudget,
  cteMemo?: Map<ParsedCte, ResolvedSourceColumns>
): ResolvedSourceColumns {
  if (depth > MAX_CTE_DEPTH) {
    return {
      unresolvedReason: 'unindexed',
      depthExceeded: true,
      detailMessage: `CTE/subquery nesting exceeds the ${MAX_CTE_DEPTH}-level expansion limit.`
    }
  }
  const activeBudget: ExpansionBudget = budget ?? {
    maxColumns: MAX_EXPAND_STAR_BUDGET_COLUMNS,
    maxChars: languageLimits.documentCharacters,
    maxWorkColumns: MAX_EXPAND_STAR_BUDGET_COLUMNS * (MAX_CTE_DEPTH + 1),
    separatorLength: 2,
    workColumns: 0,
    sourceVisits: 0,
    exceeded: false
  }
  if (activeBudget.exceeded) return { unresolvedReason: 'budgetExceeded' }
  if (source.kind === 'cte') {
    const cte = lookupCte(cteScope, source.cteName)
    if (!cte) return { unresolvedReason: 'absent' }
    if (cte.ambiguous || dialect === 'sqlserver' && cte.name !== source.cteName) return { unresolvedReason: 'ambiguous' }
    if (seenCtes.has(cte)) return { unresolvedReason: 'unindexed', cycleHit: true }
    if (cte.explicitColumns?.length) {
      if (cte.explicitColumns.length > activeBudget.maxColumns) {
        activeBudget.exceeded = true
        activeBudget.exceededReason = 'columns'
        activeBudget.exceededColumns = cte.explicitColumns.length
        return { unresolvedReason: 'budgetExceeded' }
      }
      activeBudget.workColumns += cte.explicitColumns.length
      if (activeBudget.workColumns > activeBudget.maxWorkColumns) {
        activeBudget.exceeded = true
        activeBudget.exceededReason = 'work'
        return { unresolvedReason: 'budgetExceeded' }
      }
      return { columns: cte.explicitColumns }
    }
    if (depth >= MAX_CTE_DEPTH) {
      return {
        unresolvedReason: 'unindexed',
        depthExceeded: true,
        detailMessage: `CTE/subquery nesting exceeds the ${MAX_CTE_DEPTH}-level expansion limit.`
      }
    }
    const cached = cteMemo?.get(cte)
    if (cached) {
      if (cached.subtreeHeight !== undefined && depth + cached.subtreeHeight > MAX_CTE_DEPTH) {
        return {
          unresolvedReason: 'unindexed',
          depthExceeded: true,
          detailMessage: `CTE/subquery nesting exceeds the ${MAX_CTE_DEPTH}-level expansion limit.`
        }
      }
      if (cached.columns && cached.columns.length > activeBudget.maxColumns) {
        activeBudget.exceeded = true
        activeBudget.exceededReason = 'columns'
        activeBudget.exceededColumns = cached.columns.length
        return { unresolvedReason: 'budgetExceeded' }
      }
      return cached
    }
    if (!cte.bodyBlock) return { unresolvedReason: 'unindexed' }
    const nextSeen = new Set(seenCtes)
    nextSeen.add(cte)
    const rawResolved = resolveBlockColumns(cte.bodyBlock, dialect, defaults, answersByKey, nextSeen, depth + 1, activeBudget, cteMemo)
    const resolved: ResolvedSourceColumns = rawResolved.columns
      ? { ...rawResolved, subtreeHeight: (rawResolved.subtreeHeight ?? 0) + 1 }
      : rawResolved
    if (cteMemo && resolved.unresolvedReason !== 'budgetExceeded' && !resolved.depthExceeded && !resolved.cycleHit) {
      cteMemo.set(cte, resolved)
    }
    return resolved
  }
  if (source.kind === 'derived') {
    if (source.explicitColumns?.length) {
      if (source.explicitColumns.length > activeBudget.maxColumns) {
        activeBudget.exceeded = true
        activeBudget.exceededReason = 'columns'
        activeBudget.exceededColumns = source.explicitColumns.length
        return { unresolvedReason: 'budgetExceeded' }
      }
      activeBudget.workColumns += source.explicitColumns.length
      if (activeBudget.workColumns > activeBudget.maxWorkColumns) {
        activeBudget.exceeded = true
        activeBudget.exceededReason = 'work'
        return { unresolvedReason: 'budgetExceeded' }
      }
      return { columns: source.explicitColumns }
    }
    if (depth >= MAX_CTE_DEPTH) {
      return {
        unresolvedReason: 'unindexed',
        depthExceeded: true,
        detailMessage: `CTE/subquery nesting exceeds the ${MAX_CTE_DEPTH}-level expansion limit.`
      }
    }
    if (!source.selectBlock) return { unresolvedReason: 'unindexed' }
    const rawResolved = resolveBlockColumns(source.selectBlock, dialect, defaults, answersByKey, seenCtes, depth + 1, activeBudget, cteMemo)
    return rawResolved.columns
      ? { ...rawResolved, subtreeHeight: (rawResolved.subtreeHeight ?? 0) + 1 }
      : rawResolved
  }
  if (source.kind === 'other') return { unresolvedReason: 'unindexed', detailMessage: source.unindexableReason }

  const paths = objectLookupPaths(source, dialect, defaults)
  if (!paths.length) return { unresolvedReason: 'absent' }

  // Pick the first candidate path whose answer carries an object (or remember a loading state).
  let answer: LanguageLookupAnswer | undefined
  let loadingAnswer: LanguageLookupAnswer | undefined
  for (const path of paths) {
    const candidate = answersByKey.get(pathKey(path))
    if (!candidate) continue
    if (candidate.object) { answer = candidate; break }
    if (!loadingAnswer && (candidate.state === 'loading' || candidate.state === 'building')) loadingAnswer = candidate
  }
  if (!answer) {
    if (loadingAnswer) return { unresolvedReason: 'loading' }
    return { unresolvedReason: 'absent' }
  }

  if (answer.object?.ambiguous === true) {
    return {
      unresolvedReason: 'ambiguous',
      detailMessage: `Table '${sourceDisplayName(source)}' matches multiple schemas; qualify the table name (e.g. schema.${sourceDisplayName(source)}) before expanding SELECT *.`
    }
  }

  const isAnswerTruncated = answer.truncated === true
    && (dialect === 'bigquery' || answer.items.length === 0 || answer.items[answer.items.length - 1]?.kind === 'column')

  if (dialect === 'sqlserver' && answer.object?.detailed && answer.object.starVisibilityKnown !== true
    && !answer.object.columnsCut && !isAnswerTruncated) {
    return {
      unresolvedReason: 'visibility',
      detailMessage: `Cannot verify hidden or column-set status for '${sourceDisplayName(source)}'. Expand manually to preserve SELECT * results.`
    }
  }

  if (answer.state === 'loading' || answer.state === 'building') {
    if (!answer.object || answer.object.detailed === false) return { unresolvedReason: 'loading' }
    if (answer.object.columnsCut === true || isAnswerTruncated) return { unresolvedReason: 'truncated' }
    const extracted = extractColumnsFromAnswer(answer, dialect)
    if (extracted.hasColumnSet) {
      return {
        unresolvedReason: 'columnSet',
        detailMessage: `Table '${sourceDisplayName(source)}' defines a sparse COLUMN_SET; SELECT * returns its XML column set instead of individual sparse columns.`
      }
    }
    if (!extracted.columns.length) return { unresolvedReason: 'loading' }
    if (extracted.columns.length > activeBudget.maxColumns) {
      activeBudget.exceeded = true
      activeBudget.exceededReason = 'columns'
      activeBudget.exceededColumns = extracted.columns.length
      return { unresolvedReason: 'budgetExceeded' }
    }
    activeBudget.workColumns += extracted.columns.length
    if (activeBudget.workColumns > activeBudget.maxWorkColumns) {
      activeBudget.exceeded = true
      activeBudget.exceededReason = 'work'
      return { unresolvedReason: 'budgetExceeded' }
    }
    return { columns: extracted.columns }
  }
  if (!answer.object) return { unresolvedReason: 'absent' }
  if (answer.object.columnsCut === true || isAnswerTruncated) return { unresolvedReason: 'truncated' }
  if (answer.object.detailed === false) return { unresolvedReason: 'loading' }
  const extracted = extractColumnsFromAnswer(answer, dialect)
  if (extracted.hasColumnSet) {
    return {
      unresolvedReason: 'columnSet',
      detailMessage: `Table '${sourceDisplayName(source)}' defines a sparse COLUMN_SET; SELECT * returns its XML column set instead of individual sparse columns.`
    }
  }
  if (!extracted.columns.length) return { unresolvedReason: 'noColumns' }
  if (extracted.columns.length > activeBudget.maxColumns) {
    activeBudget.exceeded = true
    activeBudget.exceededReason = 'columns'
    activeBudget.exceededColumns = extracted.columns.length
    return { unresolvedReason: 'budgetExceeded' }
  }
  activeBudget.workColumns += extracted.columns.length
  if (activeBudget.workColumns > activeBudget.maxWorkColumns) {
    activeBudget.exceeded = true
    activeBudget.exceededReason = 'work'
    return { unresolvedReason: 'budgetExceeded' }
  }
  return { columns: extracted.columns }
}

/** Checks whether a BigQuery `qualifier.*` refers to a `STRUCT` / `RECORD` field on one of `sources` rather than a table. */
async function probeBigQueryStructWildcard(
  qualifier: readonly string[],
  targetLabel: string,
  sources: readonly StarFromSource[],
  cteScope: CteScope,
  options: ExpandStarOptions
): Promise<{ readonly kind: 'struct' } | { readonly kind: 'notFound' } | { readonly kind: 'capExceeded'; readonly message: string }> {
  if (options.dialect !== 'bigquery' || !qualifier.length || !sources.length) return { kind: 'notFound' }
  if (!options.lookup || options.indexState === 'disconnected' || options.indexState === 'none' || options.indexState === 'stale') {
    return { kind: 'notFound' }
  }

  // Match either `tableAlias.structCol.*` or bare `structCol.*` / `structCol.nested.*`.
  const candidates: Array<{ readonly sources: readonly StarFromSource[]; readonly fieldPath: string }> = []
  if (qualifier.length >= 2) {
    const matchingSources = sources.filter(src => matchesQualifier(src, [qualifier[0]], options.dialect, sources.length))
    if (matchingSources.length) {
      candidates.push({ sources: matchingSources, fieldPath: qualifier.slice(1).join('.').toLowerCase() })
    }
  }
  candidates.push({ sources, fieldPath: qualifier.join('.').toLowerCase() })

  const neededObjects: Extract<StarFromSource, { kind: 'object' }>[] = []
  const problem = collectNeededObjectSources(sources, cteScope, neededObjects)
  if (problem === 'using') return { kind: 'notFound' }
  if (problem === 'budget') {
    return {
      kind: 'capExceeded',
      message: `Expanding ${targetLabel} exceeds the ${MAX_COLLECT_OBJECT_STEPS.toLocaleString()}-source traversal limit. Expand manually or narrow the FROM clause.`
    }
  }
  if (!neededObjects.length) return { kind: 'notFound' }

  const uniquePaths = new Map<string, readonly string[]>()
  for (const obj of neededObjects) {
    for (const path of objectLookupPaths(obj, options.dialect, options.defaults)) {
      const key = pathKey(path)
      if (!uniquePaths.has(key)) uniquePaths.set(key, path)
    }
  }
  if (uniquePaths.size > MAX_LOOKUP_PATHS) {
    return {
      kind: 'capExceeded',
      message: `Expanding ${targetLabel} requires ${uniquePaths.size} catalog lookups, exceeding the ${MAX_LOOKUP_PATHS}-path lookup limit. Expand manually or narrow the FROM clause.`
    }
  }
  if (!uniquePaths.size) return { kind: 'notFound' }
  const answersByKey = await batchedLookupPaths(uniquePaths, options.dialect, options.lookup, false)
  if (!answersByKey) return { kind: 'notFound' }

  for (const candidate of candidates) {
    const prefix = `${candidate.fieldPath}.`
    const objs: Extract<StarFromSource, { kind: 'object' }>[] = []
    collectNeededObjectSources(candidate.sources, cteScope, objs)
    for (const obj of objs) {
      for (const path of objectLookupPaths(obj, options.dialect, options.defaults)) {
        const answer = answersByKey.get(pathKey(path))
        if (!answer) continue
        for (const item of answer.items) {
          if (item.kind !== 'bqColumn' && item.kind !== 'column') continue
          const low = item.name.toLowerCase()
          if (low.startsWith(prefix)) return { kind: 'struct' }
          if (low === candidate.fieldPath && /\b(?:struct|record)\b/i.test(item.type ?? '')) return { kind: 'struct' }
        }
      }
    }
  }
  return { kind: 'notFound' }
}

function formatSourcePrefix(
  source: StarFromSource,
  dialect: ExpandStarDialect,
  duplicateRefNames: ReadonlySet<string>,
  writtenQualifier?: readonly string[]
): string | undefined {
  if (source.alias) return quoteSqlIdentifier(source.alias, dialect)
  if (writtenQualifier && writtenQualifier.length > 0) {
    if (dialect === 'sqlserver') {
      return writtenQualifier.map(part => part ? quoteSqlIdentifier(part, dialect) : '').join('.')
    }
    if (writtenQualifier.length === 1) return quoteSqlIdentifier(writtenQualifier[0], dialect)
    if (source.refName && !duplicateRefNames.has(source.refName.toLowerCase())) {
      return quoteSqlIdentifier(source.refName, dialect)
    }
    return writtenQualifier.map(part => quoteSqlIdentifier(part, dialect)).join('.')
  }
  if (source.kind === 'object' && source.refName && duplicateRefNames.has(source.refName.toLowerCase()) && source.parts.length >= 2) {
    return source.parts.map(part => part ? quoteSqlIdentifier(part, dialect) : '').join('.')
  }
  return source.refName ? quoteSqlIdentifier(source.refName, dialect) : undefined
}

function sourceDisplayName(source: StarFromSource): string {
  if (source.kind === 'object') return source.parts.filter(Boolean).join('.')
  if (source.kind === 'cte') return source.cteName
  return source.alias ?? source.refName ?? '(subquery)'
}

function collidingAliases(sources: readonly StarFromSource[]): boolean {
  const names = new Map<string, StarFromSource>()
  for (const source of sources) {
    if (!source.refName) continue
    const key = source.refName.toLowerCase()
    const previous = names.get(key)
    if (previous && (source.alias || previous.alias || previous.kind !== 'object' || source.kind !== 'object' ||
      pathKey(source.parts) === pathKey(previous.parts))) return true
    names.set(key, source)
  }
  return false
}

export function selectedStarSources(target: StarTarget, dialect: ExpandStarDialect): readonly StarFromSource[] | undefined {
  if (collidingAliases(target.sources)) return
  if (!target.qualifier) return target.sources
  const matching = target.sources.filter(src => matchesQualifier(src, target.qualifier!, dialect, target.sources.length))
  return matching.length > 1 ? undefined : matching
}

function starReferences(sources: readonly StarFromSource[]) {
  const names = new Set<string>(), duplicateRefNames = new Set<string>()
  for (const src of sources) {
    if (!src.refName) continue
    const name = src.refName.toLowerCase()
    if (names.has(name)) duplicateRefNames.add(name)
    names.add(name)
  }
  return { names, duplicateRefNames }
}

// Two datasets can both contain e.g. Orders. BigQuery needs aliases to prefix their columns.
function ambiguousBigQuerySources(selected: readonly StarFromSource[], duplicates: ReadonlySet<string>) {
  return selected.filter(src => !src.alias && src.refName && duplicates.has(src.refName.toLowerCase()))
}

/** After source selection, rule out known shape failures before offering an advisory edit.
 * Metadata, modifier names and size limits are still checked by expandStarTarget on invocation. */
export function supportsBigQueryStarShape(target: StarTarget, selected: readonly StarFromSource[]): boolean {
  if (!selected.length || target.invalidModifiers || !target.qualifier && nonPrefixUsing(target.block)) return false
  return target.sources.length < 2 || !ambiguousBigQuerySources(selected, starReferences(target.sources).duplicateRefNames).length
}

/** Only a named, directly enumerated local shape is safe to join to backend syntax evidence. */
export function isDirectStarSource(target: StarTarget, source: StarFromSource): boolean {
  // ScriptDom checks each VALUES row against this column list. An unsupported SELECT can also lack a block.
  if (source.kind === 'derived' && source.values) return !!source.alias && !!source.explicitColumns?.length
  const cte = source.kind === 'cte' ? lookupCte(target.block.cteScope, source.cteName) : undefined
  const block = source.kind === 'derived' ? source.selectBlock : cte?.bodyBlock
  const names = source.kind === 'derived' ? source.explicitColumns : cte?.explicitColumns
  return !!block?.selectItems.length && !cte?.ambiguous && (!names || names.length === block.selectItems.length) &&
    block.selectItems.every((item, i) => item.kind === 'column' && !!(names?.[i] ?? item.name))
}

function uniqueReplacements(items: readonly StarReplaceItem[], columns: readonly string[]): boolean {
  const remaining = new Set(items.map(item => item.alias.toLowerCase()))
  const matched = new Set<string>()
  for (const column of columns) {
    const key = column.toLowerCase()
    if (matched.has(key)) return false
    if (remaining.delete(key)) matched.add(key)
  }
  return matched.size === items.length
}

// GoogleSQL binds ? by lexical position. REPLACE lists are written in arbitrary order
// but expansion emits their expressions in schema order. Each expression stays intact.
function preservesPositionalBindings(items: readonly StarReplaceItem[], expanded: readonly ExpandedColumnEntry[]) {
  if (items.length < 2) return true
  const order = new Map<string, number>()
  for (const { alias, expression } of items) {
    if (expression.includes('?') && scanGoogleSql(expression).some(t => t.kind === 'punctuation' && expression[t.start] === '?'))
      order.set(alias.toLowerCase(), order.size)
  }
  if (order.size < 2) return true
  let next = 0
  for (const entry of expanded) {
    if (!entry.replaced) continue
    const expected = order.get(entry.name.toLowerCase())
    if (expected !== undefined && expected !== next++) return false
  }
  return next === order.size
}

/** Expands a wildcard using the supplied index lookup and script-local CTE / derived-table shapes. */
export async function expandStarTarget(target: StarTarget, options: ExpandStarOptions): Promise<ExpandStarResult> {
  const maxColumns = Math.max(1, options.maxColumns ?? DEFAULT_EXPAND_STAR_CAP)
  const separator = options.separator ?? ', '
  const unsupportedModifiers = (): ExpandStarResult => ({
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
    message: 'Cannot match the wildcard modifiers to the selected columns. Expand manually.'
  })
  if (target.invalidModifiers) return unsupportedModifiers()

  if (!target.sources.length) {
    return { status: 'noSources', target, columnCount: 0, maxColumns, message: 'No FROM table or CTE found to expand *.' }
  }

  const targetSources = selectedStarSources(target, options.dialect)
  if (!targetSources) return {
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
    message: 'Use distinct table aliases before expanding SELECT *.'
  }

  if (!targetSources.length) {
    const label = target.qualifier?.join('.') ?? '*'
    if (target.qualifier) {
      const probe = await probeBigQueryStructWildcard(target.qualifier, target.label, target.sources, target.block.cteScope, options)
      if (probe.kind === 'struct') {
        return {
          status: 'structWildcard',
          target,
          columnCount: 0,
          maxColumns,
          canRefresh: false,
          message: `'${label}.*' expands a STRUCT field rather than a table.`
        }
      }
      if (probe.kind === 'capExceeded') {
        return {
          status: 'capExceeded',
          target,
          columnCount: 0,
          maxColumns,
          canRefresh: false,
          budgetExceeded: true,
          message: probe.message
        }
      }
    }
    return {
      status: 'unresolvedSource',
      target,
      columnCount: 0,
      maxColumns,
      canRefresh: false,
      unresolvedSources: [label],
      message: `Could not match '${label}' to any table or alias in the FROM clause.`
    }
  }

  // Collect every catalog object required across target sources (and any CTEs / subqueries they read via `*`).
  const neededObjects: Extract<StarFromSource, { kind: 'object' }>[] = []
  const problem = !target.qualifier && nonPrefixUsing(target.block) ? 'using' :
    collectNeededObjectSources(targetSources, target.block.cteScope, neededObjects)
  if (problem === 'using') return {
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
    message: 'Cannot determine the column order of this nested JOIN ... USING. Expand manually.'
  }
  if (problem === 'budget') {
    return {
      status: 'capExceeded',
      target,
      columnCount: 0,
      maxColumns,
      canRefresh: false,
      budgetExceeded: true,
      message: `Expanding ${target.label} exceeds the ${MAX_COLLECT_OBJECT_STEPS.toLocaleString()}-source traversal limit. Expand manually or narrow the FROM clause.`
    }
  }

  let answersByKey = new Map<string, LanguageLookupAnswer>()
  if (neededObjects.length > 0) {
    if (options.indexState === 'disconnected' || !options.lookup) {
      return {
        status: 'disconnected',
        target,
        columnCount: 0,
        maxColumns,
        canRefresh: false,
        message: 'Connect to a server with an indexed catalog to expand SELECT *.'
      }
    }

    // Deduplicate lookup paths before checking index state so over-cap queries never offer a useless Refresh.
    const uniquePaths = new Map<string, readonly string[]>()
    for (const obj of neededObjects) {
      const paths = objectLookupPaths(obj, options.dialect, options.defaults)
      if (!paths.length && options.dialect === 'sqlserver' &&
        (obj.parts.at(-2) || effectiveTsqlDefaultSchema(obj, options.defaults)) === '*') return {
        status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
        message: 'Cannot distinguish a SQL Server schema named * from an omitted schema in the catalog.'
      }
      // Refresh cannot prove a session default or distinguish a temporary table.
      if (!paths.length && options.dialect === 'bigquery' && obj.parts.length < 3) return {
        status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
        message: 'Cannot verify the BigQuery table in this session. Use project.dataset.table to identify a permanent table.'
      }
      for (const path of paths) {
        const key = pathKey(path)
        if (!uniquePaths.has(key)) uniquePaths.set(key, path)
      }
    }

    if (uniquePaths.size > MAX_LOOKUP_PATHS) {
      return {
        status: 'capExceeded',
        target,
        columnCount: 0,
        maxColumns,
        canRefresh: false,
        budgetExceeded: true,
        message: `Expanding ${target.label} requires ${uniquePaths.size} catalog lookups, exceeding the ${MAX_LOOKUP_PATHS}-path lookup limit. Expand manually or narrow the FROM clause.`
      }
    }

    if (options.indexState === 'stale') {
      return {
        status: 'indexStale',
        target,
        columnCount: 0,
        maxColumns,
        canRefresh: true,
        message: 'Catalog index is stale. Refresh the local cache before expanding SELECT *.'
      }
    }
    if (options.indexState === 'none') {
      return {
        status: 'indexUnavailable',
        target,
        columnCount: 0,
        maxColumns,
        canRefresh: true,
        message: 'Search Objects index is not built yet. Build or refresh the local cache to expand SELECT *.'
      }
    }

    if (uniquePaths.size > 0) {
      const batched = await batchedLookupPaths(uniquePaths, options.dialect, options.lookup, true)
      if (!batched) {
        return {
          status: 'indexUnavailable',
          target,
          columnCount: 0,
          maxColumns,
          canRefresh: true,
          message: 'Search Objects index is currently unavailable. Refresh the local cache and try again.'
        }
      }
      answersByKey = batched
    }
  }

  const { names: refNames, duplicateRefNames } = starReferences(target.sources)
  const shouldPrefix = !!target.qualifier || target.sources.length > 1
  if (options.dialect === 'bigquery' && shouldPrefix) {
    const duplicateUnaliased = ambiguousBigQuerySources(targetSources, duplicateRefNames)
    if (duplicateUnaliased.length > 0) {
      return {
        status: 'unresolvedSource',
        target,
        columnCount: 0,
        maxColumns,
        canRefresh: false,
        unresolvedSources: duplicateUnaliased.map(sourceDisplayName),
        message: 'Add table aliases to disambiguate duplicate table names in BigQuery before expanding SELECT *.'
      }
    }
  }

  const exceptSet = new Set(target.exceptColumns.map(name => name.toLowerCase()))
  const unmatchedExclusions = new Set(exceptSet)
  const replaceMap = new Map(target.replaceItems.map(item => [item.alias.toLowerCase(), item]))

  const maxColumnsBudget = Math.max(maxColumns * 10, MAX_EXPAND_STAR_BUDGET_COLUMNS)
  const before = target.spaceBefore ? ' ' : ''
  const after = target.spaceAfter ? ' ' : ''
  const maxCharsBudget = Math.max(0, (options.maxReplacementCharacters ?? languageLimits.documentCharacters) - before.length - after.length)
  const budget: ExpansionBudget = {
    maxColumns: maxColumnsBudget,
    maxChars: maxCharsBudget,
    maxWorkColumns: maxColumnsBudget * (MAX_CTE_DEPTH + 1),
    separatorLength: separator.length,
    workColumns: 0,
    sourceVisits: 0,
    exceeded: false
  }

  const budgetExceededResult = (reason: 'columns' | 'chars' | 'work', observedCols: number): ExpandStarResult => ({
    status: 'capExceeded',
    target,
    columnCount: reason === 'work' ? 0 : observedCols,
    maxColumns,
    canRefresh: false,
    budgetExceeded: true,
    message: reason === 'chars'
      ? `Expanding ${target.label} would push the script past the ${languageLimits.documentCharacters.toLocaleString()}-character editor limit. Expand manually or narrow the FROM clause.`
      : reason === 'work'
        ? `Expanding ${target.label} exceeds the CTE expansion work limit. Expand manually or simplify the query.`
        : `Expanding ${target.label} exceeds the safe expansion limit (more than ${maxColumnsBudget.toLocaleString()} columns). Expand manually or narrow the FROM clause.`
  })

  const cteMemo = new Map<ParsedCte, ResolvedSourceColumns>()
  const resolvedPerSource: Array<{ readonly src: StarFromSource; readonly columns: readonly string[] }> = []
  const unresolved: string[] = []
  const detailMessages: string[] = []
  let anyLoading = false
  let anyTruncated = false
  let anyRefreshable = false
  let resolvedColumnsSoFar = 0
  let nonExcludedColumnsSoFar = 0
  const usingJoins = !target.qualifier ? target.block.usingJoins : undefined

  for (const src of targetSources) {
    const resolved = resolveSourceColumns(src, target.block.cteScope, options.dialect, options.defaults, answersByKey, new Set<ParsedCte>(), 0, budget, cteMemo)
    if (resolved.unresolvedReason === 'budgetExceeded' || budget.exceeded) {
      const reason = budget.exceededReason ?? 'columns'
      const observed = reason === 'chars'
        ? resolvedColumnsSoFar
        : reason === 'work'
          ? 0
          : Math.max(resolvedColumnsSoFar, budget.exceededColumns ?? 0)
      return budgetExceededResult(reason, observed)
    }
    if (!resolved.columns) {
      if (resolved.unresolvedReason === 'loading') { anyLoading = true; anyRefreshable = true }
      else if (resolved.unresolvedReason === 'truncated') anyTruncated = true
      else if (resolved.unresolvedReason === 'absent' || resolved.unresolvedReason === 'noColumns') anyRefreshable = true
      if (resolved.detailMessage) detailMessages.push(resolved.detailMessage)
      unresolved.push(sourceDisplayName(src))
      continue
    }
    if (fieldPathCollision(options.dialect, target.qualifier, resolved.columns)) return {
      status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
      message: 'Use a table alias to distinguish this wildcard from a field path.'
    }
    resolvedColumnsSoFar += resolved.columns.length
    // Charge repeated CTE inputs even when the column arrays were memoized.
    if (usingJoins?.length) budget.workColumns += resolved.columns.length
    else if (exceptSet.size === 0) {
      if (resolvedColumnsSoFar > maxColumnsBudget) {
        return budgetExceededResult('columns', resolvedColumnsSoFar)
      }
    } else {
      for (const col of resolved.columns) {
        if (!exceptSet.has(col.toLowerCase())) {
          if (++nonExcludedColumnsSoFar > maxColumnsBudget) {
            return budgetExceededResult('columns', nonExcludedColumnsSoFar)
          }
        } else if (++budget.workColumns > budget.maxWorkColumns) {
          return budgetExceededResult('work', 0)
        }
      }
    }
    if (budget.workColumns > budget.maxWorkColumns) {
      return budgetExceededResult('work', 0)
    }
    resolvedPerSource.push({ src, columns: resolved.columns })
  }

  if (unresolved.length > 0) {
    return {
      status: anyTruncated ? 'truncated' : anyLoading ? 'indexUnavailable' : 'unresolvedSource',
      target,
      columnCount: 0,
      maxColumns,
      canRefresh: !anyTruncated && anyRefreshable,
      unresolvedSources: unresolved,
      message: anyTruncated
        ? `Column list for ${unresolved.join(', ')} is incomplete or truncated in the cached index. Expand manually to avoid dropping columns.`
        : anyLoading
          ? `Search Objects index is still loading columns for ${unresolved.join(', ')}. Try again in a moment.`
          : detailMessages.length > 0 && !anyRefreshable
            ? detailMessages[0]
            : anyRefreshable
              ? `Columns for ${unresolved.join(', ')} are not in the cached index. Refresh the local cache and try again.`
              : `Columns for ${unresolved.join(', ')} cannot be expanded automatically.`
    }
  }

  const usingKeys = usingJoins?.length ? buildUsingCoalescePlan(usingJoins, resolvedPerSource.map(item => item.columns)) : undefined
  if (usingJoins?.length && !usingKeys) return {
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false, message: invalidUsing
  }

  const entries: ExpandedColumnEntry[] = []
  const input = (sourceIndex: number, index: number): ExpandedColumnInput => {
    const { src, columns } = resolvedPerSource[sourceIndex]
    return {
      sourceKind: src.kind, sourceIndex, ordinal: index + 1, name: columns[index], span: src.span,
      path: src.kind === 'object' ? src.parts : src.kind === 'cte' ? [src.cteName] : src.refName ? [src.refName] : undefined
    }
  }
  let estimatedReplacementLength = 0
  const emitColumn = (colName: string, prefix: string | undefined, inputs: ExpandedColumnInput[]): 'ok' | 'columns' | 'chars' => {
    const lower = colName.toLowerCase()
    if (exceptSet.has(lower)) { unmatchedExclusions.delete(lower); return 'ok' }
    const replacementItem = replaceMap.get(lower)
    const entry: ExpandedColumnEntry = replacementItem
      ? {
        name: replacementItem.alias,
        sql: `${replacementItem.expression} AS ${quoteSqlIdentifier(replacementItem.alias, options.dialect)}`,
        replaced: true,
        replacementSpan: replacementItem.expressionSpan
      }
      : (() => {
        const quoted = quoteSqlIdentifier(colName, options.dialect)
        return {
          name: colName,
          inputs,
          ...prefix ? { qualifier: prefix } : {},
          sql: prefix ? `${prefix}.${quoted}` : quoted
        }
      })()
    const nextLength = estimatedReplacementLength + (entries.length > 0 ? separator.length : 0) + entry.sql.length
    if (entries.length + 1 > maxColumnsBudget) return 'columns'
    if (nextLength > maxCharsBudget) return 'chars'
    estimatedReplacementLength = nextLength
    entries.push(entry)
    return 'ok'
  }

  if (usingKeys) {
    // The plan proved that every remaining occurrence of a key contributes to
    // the same output. Keep source positions, including repeated aliases.
    const contributors = new Map<string, ExpandedColumnInput[]>()
    resolvedPerSource.forEach(({ columns }, index) => {
      columns.forEach((name, column) => {
        const key = name.toLowerCase()
        if (!usingKeys.has(key)) return
        let list = contributors.get(key)
        if (!list) contributors.set(key, list = [])
        list.push(input(index, column))
      })
    })
    for (const [key, column] of usingKeys) {
      const emitStatus = emitColumn(column, undefined, contributors.get(key) ?? [])
      if (emitStatus !== 'ok') return budgetExceededResult(emitStatus, emitStatus === 'columns' ? entries.length + 1 : entries.length)
    }
  }

  // Only emitted references must be addressable. EXCEPT can remove every
  // occurrence of a duplicate name, and distinct aliases can disambiguate it.
  const owners = new Map<string, number>() // -1 marks an unqualified reference.
  for (let srcIdx = 0; srcIdx < resolvedPerSource.length; srcIdx++) {
    const { src, columns } = resolvedPerSource[srcIdx]
    // In GoogleSQL, a bare reference to a range variable selects the whole row.
    const rangeName = options.dialect === 'bigquery' ? src.refName?.toLowerCase() : undefined
    const sourcePrefix = shouldPrefix || rangeName ? formatSourcePrefix(src, options.dialect, duplicateRefNames, target.qualifier) : undefined
    for (const [index, colName] of columns.entries()) {
      const lower = colName.toLowerCase()
      if (usingKeys?.has(lower)) continue
      const prefix = shouldPrefix || lower === rangeName ? sourcePrefix : undefined
      if (!exceptSet.has(lower)) {
        const key = options.dialect === 'bigquery' ? lower : colName
        const previous = owners.get(key)
        if (previous !== undefined && (previous === srcIdx || previous === -1 || !prefix)) return {
          status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
          message: 'Give duplicate columns distinct aliases before expanding this wildcard.'
        }
        owners.set(key, prefix ? srcIdx : -1)
      }
      const emitStatus = emitColumn(colName, prefix, [input(srcIdx, index)])
      if (emitStatus !== 'ok') return budgetExceededResult(emitStatus, emitStatus === 'columns' ? entries.length + 1 : entries.length)
    }
  }

  if (unmatchedExclusions.size || target.replaceItems.length &&
    !uniqueReplacements(target.replaceItems, entries.map(entry => entry.name))) return unsupportedModifiers()
  // A coalesced USING key cannot safely be qualified with either input. An
  // anonymous input can likewise have a column shadowed by a joined alias.
  if (options.dialect === 'bigquery' && entries.some(entry =>
    !entry.qualifier && !entry.replaced && refNames.has(entry.name.toLowerCase()))) return {
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
    message: 'Use table aliases distinct from unqualified column names before expanding this wildcard.'
  }
  if (!preservesPositionalBindings(target.replaceItems, entries)) return {
    status: 'unresolvedSource', target, columnCount: 0, maxColumns, canRefresh: false,
    message: 'Expanding this wildcard would reorder positional parameters. Expand manually to keep their bindings.'
  }
  if (!entries.length) {
    return {
      status: 'noColumns',
      target,
      columnCount: 0,
      maxColumns,
      canRefresh: false,
      message: 'No columns remained after applying EXCEPT / resolving target sources.'
    }
  }

  const replacement = before + entries.map(entry => entry.sql).join(separator) + after
  if (entries.length > maxColumns && !options.allowOverCap) {
    return {
      status: 'capExceeded',
      target,
      replacement,
      columnCount: entries.length,
      maxColumns,
      columns: entries,
      message: `Expanding ${target.label} produces ${entries.length} columns (cap: ${maxColumns}). Confirm to expand all ${entries.length} columns.`
    }
  }

  return {
    status: 'ok',
    target,
    replacement,
    columnCount: entries.length,
    maxColumns,
    columns: entries
  }
}

/**
 * Convenience entry point: detects the `SELECT *` / `SELECT t.*` at `[startOffset, endOffset]` in `sql`
 * and expands it using Varia's cached `language.lookup` index.
 */
export async function expandStarAtOffset(
  sql: string,
  startOffset: number,
  options: ExpandStarOptions & { readonly endOffset?: number; readonly matchEnclosingSelect?: boolean }
): Promise<ExpandStarResult> {
  const maxColumns = Math.max(1, options.maxColumns ?? DEFAULT_EXPAND_STAR_CAP)
  const target = findStarAtRange(sql, options.dialect, startOffset, options.endOffset ?? startOffset, {
    matchEnclosingSelect: options.matchEnclosingSelect
  })
  if (!target) return { status: 'noStar', columnCount: 0, maxColumns }
  return expandStarTarget(target, options)
}
