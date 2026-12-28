import { formatBytes } from '../bigquery/cost'
import { findStarsInQuery, keywordOf, matchesStarPath, selectedStarSources, starPathKey, supportsBigQueryStarShape, type ExpandStarDefaults, type StarFromSource, type StarTarget } from '../completion/expand-star'
import type { IndexLookup, TextSpan } from '../completion/model'
import { languageLookupLimits, type LanguageLookupAnswer, type LanguageLookupObject, type LanguageLookupPath } from '../language-lookup'
import { googleSqlReservedKeywords } from './catalog'
import { scanGoogleSql, type GoogleSqlToken } from './lexer'

/** Minimum table byte size (100 MiB) to warn on an unfiltered partitioned table without `requirePartitionFilter`. */
export const COST_HYGIENE_PARTITION_MIN_BYTES = 100 * 1024 * 1024
/** Minimum column count (15) for the `SELECT *` wide-table hint. */
export const COST_HYGIENE_WIDE_TABLE_MIN_COLUMNS = 15
/** Minimum table byte size (50 MiB) for the `SELECT *` wide-table hint. */
export const COST_HYGIENE_WIDE_TABLE_MIN_BYTES = 50 * 1024 * 1024
/** Maximum distinct table lookups per query analysis pass. */
export const COST_HYGIENE_MAX_TABLES = 32
/** Maximum cost-hygiene hints emitted per query analysis pass (with exact total kept for truncation UI). */
export const COST_HYGIENE_MAX_HINTS = 200
/** Maximum query blocks analyzed per pass to bound work on adversarial scripts. */
export const COST_HYGIENE_MAX_BLOCKS = 8_192
// Each wildcard can inspect every FROM input during qualification and column checks.
const MAX_STAR_SOURCE_VISITS = 65_536
/** Maximum subquery/CTE/parenthesis recursion depth before deeper ranges are treated as opaque. */
export const COST_HYGIENE_MAX_DEPTH = 256

export type CostHygieneHintCode = 'unfiltered-partition' | 'select-star-wide' | 'clustering-prefix'

export interface CostHygieneHint {
  readonly code: CostHygieneHintCode
  readonly severity: 'info' | 'hint'
  readonly message: string
  readonly detail: string
  /** What to do in the editor, said only there: the badge's list has a button for it. */
  readonly editorDetail?: string
  readonly span: TextSpan
  readonly tableName: string
  readonly column?: string
  readonly leadingColumn?: string
  readonly starLabel?: string
  /** Enclosing statement for the optional editor shortcut. Advisory-only findings omit it. */
  readonly starSite?: TextSpan & { readonly qualified: boolean; readonly usesDefaults: boolean }
}

export interface CostHygieneAnalysisResult {
  readonly hints: readonly CostHygieneHint[]
  readonly totalHints: number
  readonly truncated: boolean
  /** Some tables were left out: their names need a default project or dataset that is not certain. */
  readonly limited?: true
}

interface Tok extends GoogleSqlToken {
  readonly text: string
  readonly upper: string
}

interface BlockTableSource {
  readonly parts: readonly string[]
  readonly alias?: string
  readonly refName: string
  readonly span: TextSpan
  /** The first word of a dotted path, in lower case, and the range variables around the block: one of that name makes the path its array, not a table. */
  readonly outer?: { readonly name: string; readonly ranges: RangeScope }
}

/** The range variables (table names and aliases) of a block's FROM, and of the blocks around it. */
interface RangeScope {
  readonly parent?: RangeScope
  readonly names: Set<string>
}

function hasRange(scope: RangeScope | undefined, nameLower: string): boolean {
  for (let cur = scope; cur; cur = cur.parent) if (cur.names.has(nameLower)) return true
  return false
}

interface PredicateRef {
  readonly qualifierParts?: readonly string[]
  readonly column: string
  readonly span: TextSpan
}

interface QueryBlockInfo {
  sources: readonly BlockTableSource[]
  readonly predicateRefs: readonly PredicateRef[]
  readonly outerPredicateRefs: PredicateRef[]
  /** True when this block sits inside a CTE or derived subquery whose outer query has a WHERE/ON predicate. */
  hasOuterWhere: boolean
}

interface CteEntry {
  node?: BlockNode
  readonly order: number
}

/** O(1) parent-pointer lexical CTE scope avoiding quadratic Set/Map copying across large WITH chains. */
interface CteScope {
  readonly parent?: CteScope
  readonly entries?: ReadonlyMap<string, CteEntry>
  readonly visibleUpTo: number
  /** What a correlated subquery here can name besides tables. */
  readonly ranges?: RangeScope
}

const EMPTY_CTE_SCOPE: CteScope = { visibleUpTo: -1 }

function lookupCte(scope: CteScope | undefined, nameLower: string): { readonly found: boolean; readonly node?: BlockNode } {
  let cur = scope
  while (cur) {
    const hit = cur.entries?.get(nameLower)
    if (hit && hit.order <= cur.visibleUpTo) return { found: true, node: hit.node }
    cur = cur.parent
  }
  return { found: false }
}

interface NestedBlockEdge {
  readonly target: BlockNode
  readonly aliasLower?: string
  readonly cteNameLower?: string
  readonly predicates: readonly PredicateRef[]
}

/** Lazy DAG node for one analyzed query range so transitive CTE/subquery predicate pushdown runs once in linear time. */
interface BlockNode {
  readonly ownBlocks: QueryBlockInfo[]
  readonly edges: NestedBlockEdge[]
  incomingEdgeCount: number
  hasOuterWhere: boolean
  outerPredMap?: Map<string, PredicateRef>
}

interface AnalysisContext {
  readonly blocks: QueryBlockInfo[]
  readonly nodes: BlockNode[]
}

const RESERVED: ReadonlySet<string> = new Set(googleSqlReservedKeywords)
const JOIN_WORDS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER'])
// A FROM and a predicate end only at reserved words, since any other can be a table, an alias or a column in them:
// `WITH OFFSET offset`, `UNNEST(p.options) AS options`. isPivot tells the PIVOT operator from such a name.
const FROM_END = new Set(['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'FETCH', 'SET', 'SELECT', 'WHEN', 'UNION', 'INTERSECT', 'EXCEPT'])
const PREDICATE_END = new Set(['GROUP', 'ORDER', 'LIMIT', 'FETCH', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT', 'SET', 'WHEN'])
const NOT_ALIAS_WORDS = new Set([...FROM_END, ...JOIN_WORDS, 'ON', 'USING', 'WITH', 'AS', 'FOR', 'TABLESAMPLE', 'AND', 'OR', 'NOT', 'FROM', 'INTO', 'BY'])
const NON_COLUMN_WORDS = new Set([
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'BETWEEN', 'LIKE', 'ILIKE', 'REGEXP', 'CONTAINS',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'SAFE_CAST', 'AS', 'EXISTS', 'ALL', 'ANY', 'SOME', 'DISTINCT',
  'INTERVAL', 'DATE', 'DATETIME', 'TIME', 'TIMESTAMP', 'NUMERIC', 'BIGNUMERIC', 'STRING', 'INT64', 'FLOAT64', 'BOOL', 'BYTES', 'JSON',
  'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MILLISECOND', 'MICROSECOND',
  'CURRENT_DATE', 'CURRENT_DATETIME', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'EXTRACT', 'FROM', 'AT', 'ZONE', 'COLLATE',
  'ARRAY', 'STRUCT', 'RANGE', 'UNNEST', 'OVER', 'PARTITION', 'ORDER', 'BY', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST',
  'PRECEDING', 'FOLLOWING', 'UNBOUNDED', 'CURRENT', 'ROW', 'ROWS', 'GROUPS', 'ESCAPE', 'USING', 'ON', 'WHERE', 'HAVING', 'QUALIFY',
  'UNKNOWN', 'NAN', 'INFINITY', 'DEFAULT'
])

const isWord = (t: Tok | undefined, ...words: string[]): boolean => !!t && t.kind === 'word' && words.includes(t.upper)
const isPunct = (t: Tok | undefined, ...chars: string[]): boolean => !!t && t.kind === 'punctuation' && chars.includes(t.text)
const isName = (t: Tok | undefined): t is Tok => !!t && (t.kind === 'word' || t.kind === 'quotedIdentifier')
const isPiece = (t: Tok | undefined): t is Tok => !!t && (t.kind === 'word' || t.kind === 'number')

const startsQuery = (t: Tok | undefined): boolean => isWord(t, 'SELECT', 'WITH', 'FROM')

/** The pipe operator `|>`, which ends every clause before it. */
const isPipe = (toks: readonly Tok[], at: number): boolean => isPunct(toks[at], '|') && isPunct(toks[at + 1], '>') && toks[at].end === toks[at + 1].start

function unescapeQuoted(part: string): string {
  return part.replace(/\\(.)/g, '$1')
}

function splitBacktickBody(body: string): string[] {
  const colon = body.indexOf(':')
  if (colon > 0) {
    const domain = body.slice(0, colon)
    if (domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.') && !domain.includes('..')) {
      const dot = body.indexOf('.', colon + 1)
      if (dot < 0) return [unescapeQuoted(body)]
      return [unescapeQuoted(body.slice(0, dot)), ...body.slice(dot + 1).split('.').map(unescapeQuoted)]
    }
  }
  return body.split('.').map(unescapeQuoted)
}

function partsOf(tok: Tok): string[] {
  if (tok.kind === 'word') return [tok.text]
  const body = tok.open ? tok.text.slice(1).split(/\s/)[0] : tok.text.slice(1, -1)
  return splitBacktickBody(body)
}

function tokenize(sql: string): Tok[] {
  const raw = scanGoogleSql(sql)
  const out: Tok[] = []
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]
    if (tok.kind === 'whitespace' || tok.kind === 'comment') continue
    const text = sql.slice(tok.start, tok.end)
    if (tok.kind === 'number' && text.length >= 2 && text.endsWith('.') && /^\d+\.$/.test(text) && raw[i + 1]?.kind === 'word' && raw[i + 1].start === tok.end) {
      out.push({ kind: 'number', start: tok.start, end: tok.end - 1, text: text.slice(0, -1), upper: '' })
      out.push({ kind: 'punctuation', start: tok.end - 1, end: tok.end, text: '.', upper: '' })
      continue
    }
    // After a dot any word is a name: `t.order` starts no clause.
    out.push({ ...tok, text, upper: tok.kind === 'word' && out.at(-1)?.text !== '.' ? keywordOf(text, out) : '' })
  }
  return out
}

function buildParenMatch(toks: readonly Tok[]): Int32Array {
  const match = new Int32Array(toks.length).fill(-1)
  const stack: number[] = []
  for (let i = 0; i < toks.length; i++) {
    if (isPunct(toks[i], '(')) stack.push(i)
    else if (isPunct(toks[i], ')') && stack.length > 0) {
      const open = stack.pop()!
      match[open] = i
      match[i] = open
    }
  }
  return match
}

function readTableName(toks: readonly Tok[], from: number, end: number): { parts: string[]; next: number; span: TextSpan } | undefined {
  if (from >= end || !isName(toks[from])) return undefined
  const parts: string[] = []
  const start = toks[from].start
  let endOff = toks[from].end
  let i = from

  const readSeg = (): boolean => {
    if (i >= end) return false
    const t = toks[i]
    if (t.kind === 'quotedIdentifier') {
      parts.push(...partsOf(t))
      endOff = t.end
      i++
      return true
    }
    if (t.kind !== 'word') return false
    let seg = t.text
    endOff = t.end
    i++
    while (i + 1 < end && isPunct(toks[i], '-') && toks[i].start === endOff && isPiece(toks[i + 1]) && toks[i + 1].start === toks[i].end) {
      seg += '-' + toks[i + 1].text
      endOff = toks[i + 1].end
      i += 2
    }
    parts.push(seg)
    return true
  }

  if (!readSeg()) return undefined
  while (i < end && isPunct(toks[i], '.')) {
    if (i + 1 >= end || !(isPiece(toks[i + 1]) || toks[i + 1].kind === 'quotedIdentifier')) break
    i++
    if (toks[i].kind === 'number') {
      let seg = toks[i].text
      endOff = toks[i].end
      i++
      while (i < end && toks[i].kind === 'word' && toks[i].start === endOff) { seg += toks[i].text; endOff = toks[i].end; i++ }
      while (i + 1 < end && isPunct(toks[i], '-') && toks[i].start === endOff && isPiece(toks[i + 1]) && toks[i + 1].start === toks[i].end) {
        seg += '-' + toks[i + 1].text
        endOff = toks[i + 1].end
        i += 2
      }
      parts.push(seg)
    } else if (!readSeg()) {
      break
    }
  }
  // Wildcard table suffix without backticks (`FROM analytics.events_*`).
  if (i < end && isPunct(toks[i], '*') && toks[i].start === endOff && parts.length > 0 && !parts[parts.length - 1].endsWith('*')) {
    parts[parts.length - 1] += '*'
    endOff = toks[i].end
    i++
  }
  return parts.length ? { parts, next: i, span: { start, end: endOff } } : undefined
}

/** Whether the word at `at` is the PIVOT or UNPIVOT operator, not a table or an alias named so. */
function isPivot(toks: readonly Tok[], at: number): boolean {
  if (!isWord(toks[at], 'PIVOT', 'UNPIVOT')) return false
  return isPunct(toks[at + 1], '(')
    || isWord(toks[at], 'UNPIVOT') && isWord(toks[at + 1], 'INCLUDE', 'EXCLUDE') && isWord(toks[at + 2], 'NULLS') && isPunct(toks[at + 3], '(')
}

/** Whether a join starts at `at`. `LEFT(` and `RIGHT(` call the string functions. */
function startsJoin(toks: readonly Tok[], at: number): boolean {
  const tok = toks[at]
  return tok?.kind === 'word' && JOIN_WORDS.has(tok.upper) && !(isWord(tok, 'LEFT', 'RIGHT') && isPunct(toks[at + 1], '('))
}

function isAliasAt(toks: readonly Tok[], at: number): boolean {
  const tok = toks[at]
  if (!tok || isPivot(toks, at)) return false
  if (tok.kind === 'quotedIdentifier') return true
  if (tok.kind !== 'word') return false
  return !RESERVED.has(tok.upper) && !NOT_ALIAS_WORDS.has(tok.upper)
}

function skipModifiers(toks: readonly Tok[], at: number, end: number, match: Int32Array): number {
  let i = at
  while (i < end) {
    if (isWord(toks[i], 'FOR') && isWord(toks[i + 1], 'SYSTEM_TIME')) {
      i += 2
      // The AS of `AS OF` names no alias.
      if (isWord(toks[i], 'AS') && isWord(toks[i + 1], 'OF')) i += 2
      while (i < end && !isPipe(toks, i) && !isPunct(toks[i], ',', ')') && !startsJoin(toks, i) && !FROM_END.has(toks[i].upper) && !isPivot(toks, i) && !isWord(toks[i], 'ON', 'USING', 'AS')) {
        if (isPunct(toks[i], '(')) { i = match[i] >= 0 ? match[i] + 1 : end; continue }
        i++
      }
      continue
    }
    const pivot = isPivot(toks, i)
    if (pivot || isWord(toks[i], 'TABLESAMPLE')) {
      i++
      if (pivot) { while (i < end && !isPunct(toks[i], '(')) i++ }
      else if (i < end && toks[i].kind === 'word') i++
      if (i < end && isPunct(toks[i], '(')) i = match[i] >= 0 ? match[i] + 1 : end
      continue
    }
    break
  }
  return i
}

/** Reads the alias and the modifiers after a table or a subquery. An alias after PIVOT or UNPIVOT names the rows instead of one before it. */
function readRangeAlias(toks: readonly Tok[], at: number, end: number, match: Int32Array): { alias?: string; next: number } {
  let next = skipModifiers(toks, at, end, match)
  let alias: string | undefined
  while (next < end) {
    if (next + 1 < end && isWord(toks[next], 'AS') && isName(toks[next + 1])) next++
    else if (!isAliasAt(toks, next)) break
    alias = partsOf(toks[next]).at(-1)
    const after = skipModifiers(toks, next + 1, end, match)
    const modified = after > next + 1
    next = after
    if (!modified) break
  }
  return { alias, next }
}

/** Whether the parentheses at `open`, where a FROM expects a table, hold a join (or one table) rather than a query. */
function holdsJoin(toks: readonly Tok[], match: Int32Array, open: number): boolean {
  for (let at = open; at - open <= COST_HYGIENE_MAX_DEPTH; at++) {
    if (startsQuery(toks[at + 1])) return false
    if (!isPunct(toks[at + 1], '(')) return true
    // A group first inside it: what follows that one tells, and where nothing does, the parentheses are doubled.
    const after = match[at + 1] + 1
    if (after !== match[at]) return !isWord(toks[after], 'UNION', 'INTERSECT', 'EXCEPT', 'ORDER', 'LIMIT') && !isPipe(toks, after)
  }
  return false
}

/** Collects column references inside a pruning predicate token range (WHERE / ON / USING), without descending into subqueries. */
function collectPredicateRefs(
  toks: readonly Tok[],
  match: Int32Array,
  from: number,
  end: number,
  out: PredicateRef[],
  ctx: AnalysisContext,
  ctes: CteScope,
  depth: number
): void {
  if (depth > COST_HYGIENE_MAX_DEPTH) return
  let i = from
  while (i < end) {
    const tok = toks[i]
    if (isPunct(tok, '(')) {
      const close = match[i]
      if (close > i && close < end) {
        if (startsQuery(toks[i + 1])) {
          analyzeRange(toks, match, i + 1, close, ctes, ctx, depth + 1)
        } else {
          collectPredicateRefs(toks, match, i + 1, close, out, ctx, ctes, depth + 1)
        }
        i = close + 1
        continue
      }
    }
    if (tok.kind === 'word' || tok.kind === 'quotedIdentifier') {
      // Skip function names directly followed by `(`.
      const next = toks[i + 1]
      if (tok.kind === 'word' && isPunct(next, '(')) {
        i++
        continue
      }
      // Qualified `a.b`, `ds.tbl.col`, `proj.ds.tbl.col`, or struct access `a.col.field`
      if (isPunct(next, '.') && i + 2 < end && (isName(toks[i + 2]) || toks[i + 2].kind === 'number')) {
        const read = readTableName(toks, i, end)
        if (read && read.parts.length >= 2) {
          // Skip namespaced function calls like `NET.HOST(...)`, `SAFE.DATE(...)`, or `proj.ds.fn(...)`.
          if (read.next < end && isPunct(toks[read.next], '(')) {
            i = read.next
            continue
          }
          const parts = read.parts
          const span = read.span
          // Full path qualifier (covers `alias.col`, `table.col`, `dataset.table.col`, `project.dataset.table.col`).
          out.push({ qualifierParts: parts.slice(0, -1), column: parts[parts.length - 1], span })
          // For 3+ segments, also emit 1-part qualifier (`alias.struct_col.leaf`) in case it's a nested struct field on an alias.
          if (parts.length >= 3) {
            out.push({ qualifierParts: [parts[0]], column: parts[1], span })
          }
          i = read.next
          continue
        }
      }
      if (tok.kind === 'word' && NON_COLUMN_WORDS.has(tok.upper)) {
        i++
        continue
      }
      const parts = partsOf(tok)
      if (parts.length >= 2) {
        out.push({ qualifierParts: parts.slice(0, -1), column: parts[parts.length - 1], span: { start: tok.start, end: tok.end } })
      } else if (parts[0]) {
        out.push({ column: parts[0], span: { start: tok.start, end: tok.end } })
      }
    }
    i++
  }
}

/** Walks a query range (statement or parenthesized subquery), extracting FROM table sources and WHERE/ON/USING/MERGE predicates. */
function analyzeRange(
  toks: readonly Tok[],
  match: Int32Array,
  from: number,
  end: number,
  outerCtes: CteScope,
  ctx: AnalysisContext,
  depth = 0
): BlockNode | undefined {
  if (depth > COST_HYGIENE_MAX_DEPTH || from >= end || ctx.blocks.length >= COST_HYGIENE_MAX_BLOCKS || ctx.nodes.length >= COST_HYGIENE_MAX_BLOCKS * 2) {
    return undefined
  }
  let i = from
  let ctes = outerCtes

  // Parse leading WITH [RECURSIVE] cte AS (...), ... using one shared frame map in O(N).
  if (isWord(toks[i], 'WITH')) {
    i++
    if (i < end && isWord(toks[i], 'RECURSIVE')) i++
    const frameEntries = new Map<string, CteEntry>()
    let order = 0
    while (i < end && isName(toks[i])) {
      if (ctx.blocks.length >= COST_HYGIENE_MAX_BLOCKS || ctx.nodes.length >= COST_HYGIENE_MAX_BLOCKS * 2) break
      const cteName = partsOf(toks[i]).at(-1)!.toLowerCase()
      i++
      if (i < end && isPunct(toks[i], '(')) {
        const close = match[i]
        if (close < 0 || close >= end) break
        i = close + 1
      }
      if (i >= end || !isWord(toks[i], 'AS')) break
      i++
      if (i < end && isWord(toks[i], 'NOT')) i++
      if (i < end && isWord(toks[i], 'MATERIALIZED')) i++
      if (i >= end || !isPunct(toks[i], '(')) break
      const bodyOpen = i
      const bodyClose = match[bodyOpen]
      if (bodyClose < 0 || bodyClose >= end) break
      const cteOrder = order++
      const cteEntry: CteEntry = { order: cteOrder }
      frameEntries.set(cteName, cteEntry)
      const bodyScope: CteScope = { parent: outerCtes, entries: frameEntries, visibleUpTo: cteOrder, ranges: outerCtes.ranges }
      cteEntry.node = analyzeRange(toks, match, bodyOpen + 1, bodyClose, bodyScope, ctx, depth + 1)
      i = bodyClose + 1
      if (i < end && isPunct(toks[i], ',')) { i++; continue }
      break
    }
    if (order > 0) ctes = { parent: outerCtes, entries: frameEntries, visibleUpTo: order - 1, ranges: outerCtes.ranges }
  }

  // Split top-level UNION / INTERSECT / EXCEPT segments (ignoring `* EXCEPT (...)`).
  const segments: [number, number][] = []
  let segStart = i
  for (let k = i; k < end; k++) {
    if (isPunct(toks[k], '(')) { k = match[k] >= 0 && match[k] < end ? match[k] : end; continue }
    if (toks[k].kind === 'word' && (toks[k].upper === 'UNION' || toks[k].upper === 'INTERSECT' || (toks[k].upper === 'EXCEPT' && !isPunct(toks[k - 1], '*')))) {
      segments.push([segStart, k])
      k++
      if (k < end && isWord(toks[k], 'ALL', 'DISTINCT')) k++
      segStart = k
    }
  }
  segments.push([segStart, end])

  const node: BlockNode = { ownBlocks: [], edges: [], incomingEdgeCount: 0, hasOuterWhere: false }
  for (const [sFrom, sEnd] of segments) {
    if (sFrom >= sEnd || ctx.blocks.length >= COST_HYGIENE_MAX_BLOCKS) continue
    analyzeSingleBlock(toks, match, sFrom, sEnd, ctes, ctx, node, depth)
  }
  ctx.nodes.push(node)
  return node
}

function analyzeSingleBlock(
  toks: readonly Tok[],
  match: Int32Array,
  from: number,
  end: number,
  ctes: CteScope,
  ctx: AnalysisContext,
  node: BlockNode,
  depth: number
): void {
  const sources: BlockTableSource[] = []
  const predicateRefs: PredicateRef[] = []
  const referencedNested: { readonly alias?: string; readonly cteName?: string; readonly target: BlockNode }[] = []
  const lead = toks[from]
  // A subquery in an expression sees this block's range variables. A derived table in its FROM sees only those around the block.
  const ranges: RangeScope = { parent: ctes.ranges, names: new Set() }
  const inner: CteScope = { ...ctes, ranges }

  /** Skips an array's `WITH OFFSET [[AS] name]`, whose name is a range variable too. */
  const skipOffset = (at: number): number => {
    if (!isWord(toks[at], 'WITH') || !isWord(toks[at + 1], 'OFFSET') || at + 1 >= end) return at
    let next = at + 2
    let alias: Tok | undefined
    if (next + 1 < end && isWord(toks[next], 'AS') && isName(toks[next + 1])) { alias = toks[next + 1]; next += 2 }
    else if (next < end && isAliasAt(toks, next)) alias = toks[next++]
    ranges.names.add(alias ? partsOf(alias).at(-1)!.toLowerCase() : 'offset')
    return next
  }

  const addObjectSource = (read: { parts: string[]; next: number; span: TextSpan }, at: number): number => {
    const first = isPunct(toks[at + 1], '.') ? partsOf(toks[at]) : []
    const name = first.length === 1 ? first[0].toLowerCase() : undefined
    const { alias, next } = readRangeAlias(toks, read.next, end, match)
    const cteHit = read.parts.length === 1 ? lookupCte(ctes, read.parts[0].toLowerCase()) : { found: false }
    const refName = alias ?? read.parts[read.parts.length - 1]
    // `FROM t, t.items` reads the array `items` of each row of `t`.
    const implicitUnnest = name !== undefined && ranges.names.has(name)
    if (cteHit.found) {
      if (cteHit.node) referencedNested.push({ alias, cteName: read.parts[0].toLowerCase(), target: cteHit.node })
    } else if (!implicitUnnest && !(next < end && isPunct(toks[read.next], '('))) {
      sources.push({ parts: read.parts, alias, refName, span: read.span, ...name !== undefined && ctes.ranges ? { outer: { name, ranges: ctes.ranges } } : {} })
    }
    ranges.names.add(refName.toLowerCase())
    return skipOffset(next)
  }

  let i = from
  // A query in parentheses: what follows it (a set operation's other side is a block of its own) filters its rows.
  if (isPunct(lead, '(') && match[from] > from && match[from] < end) {
    const target = analyzeRange(toks, match, from + 1, match[from], ctes, ctx, depth + 1)
    if (target) referencedNested.push({ target })
    i = match[from] + 1
  }
  // Handle DML target: DELETE [FROM] tbl, UPDATE tbl, MERGE [INTO] tbl
  if (isWord(lead, 'DELETE', 'UPDATE', 'MERGE')) {
    let at = from + 1
    if (at < end && isWord(toks[at], 'FROM', 'INTO')) at++
    const read = readTableName(toks, at, end)
    if (read) i = addObjectSource(read, at)
  }

  while (i < end) {
    const tok = toks[i]
    if (isPunct(tok, '(')) {
      const close = match[i]
      if (close > i && close < end) {
        if (startsQuery(toks[i + 1])) analyzeRange(toks, match, i + 1, close, inner, ctx, depth + 1)
        i = close + 1
        continue
      }
    }

    // `|> AS name` names the piped rows, for the arrays a later JOIN reads from them.
    if (isPipe(toks, i) && isWord(toks[i + 2], 'AS') && i + 3 < end && isName(toks[i + 3])) {
      ranges.names.add(partsOf(toks[i + 3]).at(-1)!.toLowerCase())
      i += 4
      continue
    }

    // So does the alias of `|> PIVOT(...)` and `|> UNPIVOT(...)`.
    if (isPipe(toks, i) && i + 2 < end && isPivot(toks, i + 2)) {
      const { alias, next } = readRangeAlias(toks, i + 2, end, match)
      if (alias) ranges.names.add(alias.toLowerCase())
      i = next
      continue
    }

    const pipedJoin = isPipe(toks, i) && i + 2 < end && startsJoin(toks, i + 2)
    if (pipedJoin || isWord(tok, 'FROM') || (isWord(tok, 'USING') && isWord(lead, 'MERGE'))) {
      const isMergeUsing = isWord(tok, 'USING')
      i += pipedJoin ? 2 : 1
      // A table's name can only come first, or after a comma or a join: any other word belongs to what was read before it.
      let expected = true
      while (i < end) {
        const cur = toks[i]
        if (cur.kind === 'word' && (FROM_END.has(cur.upper) || cur.upper === 'FROM') || isPipe(toks, i)) break
        if (isPunct(cur, ',') || startsJoin(toks, i)) { expected = true; i++; continue }
        if (isWord(cur, 'ON')) {
          const onStart = i + 1
          let onEnd = onStart
          let caseDepth = 0
          while (onEnd < end) {
            const t = toks[onEnd]
            if (isPunct(t, '(')) { onEnd = match[onEnd] >= 0 && match[onEnd] < end ? match[onEnd] + 1 : end; continue }
            if (t.kind === 'word') {
              if (t.upper === 'CASE') { caseDepth++; onEnd++; continue }
              if (t.upper === 'END') { if (caseDepth > 0) caseDepth--; onEnd++; continue }
              if (t.upper === 'WHEN' && caseDepth > 0) { onEnd++; continue }
              if (startsJoin(toks, onEnd) || FROM_END.has(t.upper) || t.upper === 'FROM') break
            }
            // The closing parenthesis is that of a join in parentheses, which a PIVOT and its alias can follow.
            if (isPunct(t, ',', ')') || isPipe(toks, onEnd)) break
            onEnd++
          }
          collectPredicateRefs(toks, match, onStart, onEnd, predicateRefs, ctx, inner, depth + 1)
          i = onEnd
          continue
        }
        if (isWord(cur, 'USING') && !isMergeUsing && i + 1 < end && isPunct(toks[i + 1], '(')) {
          const open = i + 1
          const close = match[open]
          if (close > open && close < end) {
            collectPredicateRefs(toks, match, open + 1, close, predicateRefs, ctx, inner, depth + 1)
            i = close + 1
            continue
          }
        }
        if (isPunct(cur, '(')) {
          const close = match[i]
          if (close > i && close < end) {
            // A join in parentheses: its tables are read like any others.
            if (expected && holdsJoin(toks, match, i)) { i++; continue }
            const derivedNode = expected ? analyzeRange(toks, match, i + 1, close, ctes, ctx, depth + 1) : undefined
            expected = false
            const { alias: derivedAlias, next } = readRangeAlias(toks, close + 1, end, match)
            i = next
            if (derivedAlias) ranges.names.add(derivedAlias.toLowerCase())
            if (derivedNode) {
              referencedNested.push({ alias: derivedAlias, target: derivedNode })
            }
            if (isMergeUsing) break
            continue
          }
        }
        if (isWord(cur, 'UNNEST') && i + 1 < end && isPunct(toks[i + 1], '(')) {
          const close = match[i + 1]
          i = close >= 0 && close < end ? close + 1 : end
          let alias: Tok | undefined
          if (i + 1 < end && isWord(toks[i], 'AS') && isName(toks[i + 1])) { alias = toks[i + 1]; i += 2 }
          else if (i < end && isAliasAt(toks, i)) alias = toks[i++]
          if (alias) ranges.names.add(partsOf(alias).at(-1)!.toLowerCase())
          i = skipOffset(i)
          expected = false
          if (isMergeUsing) break
          continue
        }
        const read = expected ? readTableName(toks, i, end) : undefined
        if (read) {
          i = addObjectSource(read, i)
          expected = false
          if (isMergeUsing) break
          continue
        }
        i++
      }
      continue
    }

    // MERGE ... ON <search_condition> and WHEN [NOT] MATCHED [BY ...] AND <search_condition> THEN ...
    if (isWord(lead, 'MERGE') && isWord(tok, 'ON')) {
      const onStart = i + 1
      let onEnd = onStart
      let caseDepth = 0
      while (onEnd < end) {
        const t = toks[onEnd]
        if (isPunct(t, '(')) { onEnd = match[onEnd] >= 0 && match[onEnd] < end ? match[onEnd] + 1 : end; continue }
        if (t.kind === 'word') {
          if (t.upper === 'CASE') { caseDepth++; onEnd++; continue }
          if (t.upper === 'END') { if (caseDepth > 0) caseDepth--; onEnd++; continue }
          if (t.upper === 'WHEN' && caseDepth > 0) { onEnd++; continue }
          if (PREDICATE_END.has(t.upper)) break
        }
        onEnd++
      }
      collectPredicateRefs(toks, match, onStart, onEnd, predicateRefs, ctx, inner, depth + 1)
      i = onEnd
      continue
    }

    if (isWord(lead, 'MERGE') && isWord(tok, 'WHEN')
      && (isWord(toks[i + 1], 'MATCHED') || (isWord(toks[i + 1], 'NOT') && isWord(toks[i + 2], 'MATCHED')))) {
      let at = i + 1
      let caseDepth = 0
      let andPos = -1
      let thenPos = -1
      while (at < end) {
        const t = toks[at]
        if (isPunct(t, '(')) { at = match[at] >= 0 && match[at] < end ? match[at] + 1 : end; continue }
        if (t.kind === 'word') {
          if (t.upper === 'CASE') { caseDepth++; at++; continue }
          if (t.upper === 'END') { if (caseDepth > 0) caseDepth--; at++; continue }
          if (caseDepth === 0) {
            if (t.upper === 'AND' && andPos < 0) { andPos = at }
            else if (t.upper === 'THEN') { thenPos = at; break }
            else if (t.upper === 'WHEN') break
          }
        }
        at++
      }
      if (andPos >= 0 && thenPos > andPos + 1) {
        collectPredicateRefs(toks, match, andPos + 1, thenPos, predicateRefs, ctx, inner, depth + 1)
      }
      i = thenPos >= 0 ? thenPos + 1 : at
      continue
    }

    // Only WHERE (and JOIN ON / USING / MERGE ON & WHEN above) prune partitions/clustering in BigQuery; HAVING and QUALIFY evaluate
    // post-aggregation / post-window and do NOT satisfy `requirePartitionFilter` or partition/cluster pruning.
    if (isWord(tok, 'WHERE')) {
      const clauseStart = i + 1
      let clauseEnd = clauseStart
      let caseDepth = 0
      while (clauseEnd < end) {
        const t = toks[clauseEnd]
        if (isPunct(t, '(')) {
          clauseEnd = match[clauseEnd] >= 0 && match[clauseEnd] < end ? match[clauseEnd] + 1 : end
          continue
        }
        if (t.kind === 'word') {
          if (t.upper === 'CASE') { caseDepth++; clauseEnd++; continue }
          if (t.upper === 'END') { if (caseDepth > 0) caseDepth--; clauseEnd++; continue }
          if (t.upper === 'WHEN' && caseDepth > 0) { clauseEnd++; continue }
          if (PREDICATE_END.has(t.upper) || isWord(t, 'WHERE', 'HAVING', 'QUALIFY')) break
        }
        if (isPipe(toks, clauseEnd)) break
        clauseEnd++
      }
      collectPredicateRefs(toks, match, clauseStart, clauseEnd, predicateRefs, ctx, inner, depth + 1)
      i = clauseEnd
      continue
    }

    i++
  }

  for (const nested of referencedNested) {
    node.edges.push({
      target: nested.target,
      aliasLower: nested.alias?.toLowerCase(),
      cteNameLower: nested.cteName,
      predicates: predicateRefs
    })
  }

  if (sources.length > 0 && ctx.blocks.length < COST_HYGIENE_MAX_BLOCKS) {
    const blk: QueryBlockInfo = { sources, predicateRefs, outerPredicateRefs: [], hasOuterWhere: false }
    ctx.blocks.push(blk)
    node.ownBlocks.push(blk)
  }
}

/**
 * Propagates outer WHERE/ON predicates lazily down the CTE/subquery DAG in a single reverse-topological pass.
 * When a CTE is referenced more than once (e.g. `UNION ALL` or self-join), outer predicates are intersected across all
 * incoming edges so one filtered reference never hides a second unfiltered scan.
 */
function propagateOuterPredicates(nodes: readonly BlockNode[]): void {
  for (let idx = nodes.length - 1; idx >= 0; idx--) {
    const node = nodes[idx]
    if (node.hasOuterWhere && node.ownBlocks.length > 0) {
      const preds = node.outerPredMap
      for (const blk of node.ownBlocks) {
        blk.hasOuterWhere = true
        if (preds) {
          for (const ref of preds.values()) blk.outerPredicateRefs.push(ref)
        }
      }
    }
    if (node.edges.length === 0) continue
    const inherited = node.outerPredMap
    for (const edge of node.edges) {
      const target = edge.target
      const edgeHasWhere = edge.predicates.length > 0 || node.hasOuterWhere
      let edgeMap: Map<string, PredicateRef> | undefined
      if (edge.predicates.length === 0) {
        edgeMap = inherited
      } else {
        edgeMap = inherited ? new Map(inherited) : new Map()
        for (const ref of edge.predicates) {
          const qParts = ref.qualifierParts
          const matchesNested = !qParts || qParts.length === 0
            || (qParts.length === 1 && (
              (edge.aliasLower !== undefined && qParts[0].toLowerCase() === edge.aliasLower)
              || (edge.aliasLower === undefined && edge.cteNameLower !== undefined && qParts[0].toLowerCase() === edge.cteNameLower)
            ))
          if (matchesNested) {
            const colLow = ref.column.toLowerCase()
            if (!edgeMap.has(colLow)) edgeMap.set(colLow, { column: ref.column, span: ref.span })
          }
        }
        if (edgeMap.size === 0) edgeMap = undefined
      }

      if (target.incomingEdgeCount === 0) {
        target.incomingEdgeCount = 1
        target.hasOuterWhere = edgeHasWhere
        target.outerPredMap = edgeMap
      } else {
        target.incomingEdgeCount++
        target.hasOuterWhere = target.hasOuterWhere && edgeHasWhere
        if (target.outerPredMap) {
          if (!edgeMap || edgeMap.size === 0) {
            target.outerPredMap = undefined
          } else if (target.outerPredMap !== edgeMap) {
            const [smaller, larger] = target.outerPredMap.size <= edgeMap.size
              ? [target.outerPredMap, edgeMap]
              : [edgeMap, target.outerPredMap]
            const inter = new Map<string, PredicateRef>()
            for (const [k, ref] of smaller) {
              if (larger.has(k)) inter.set(k, target.outerPredMap.get(k) ?? ref)
            }
            target.outerPredMap = inter.size > 0 ? inter : undefined
          }
        }
      }
    }
  }
}

export function resolveTablePath(parts: readonly string[], defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>): readonly [string, string, string] | undefined {
  if (parts.length === 3) return [parts[0], parts[1], parts[2]]
  if (parts.length === 2 && defaults.project) return [defaults.project, parts[0], parts[1]]
  if (parts.length === 1 && defaults.project && defaults.dataset) return [defaults.project, defaults.dataset, parts[0]]
  return undefined
}

/** Extracts the partition column name from BigQuery's indexed partitioning label (e.g. `"DAY on event_date"` or `"integer range on id"`). */
export function parsePartitionColumn(partitioning: string | undefined): string | undefined {
  if (!partitioning) return undefined
  const m = /\bon\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(partitioning.trim())
  return m?.[1]
}

/** Extracts clustering column names in order from BigQuery's indexed clustering label (`"tenant_id, region, event_ts"`). */
export function parseClusteringColumns(clustering: string | undefined): readonly string[] {
  if (!clustering) return []
  return clustering.split(',').map(s => s.trim()).filter(Boolean)
}

interface ResolvedTableMeta {
  readonly path: readonly [string, string, string]
  readonly displayName: string
  readonly object: LanguageLookupObject
  readonly topLevelColumnCount: number
  readonly editable: boolean
  readonly columnNames: ReadonlySet<string>
}

// A nested SELECT can use a range variable declared outside its block, including in a
// later FROM clause. Index possible range names once per statement, limited to the
// project and dataset names that could start a resolved multipart path.
function nestedRangeNames(toks: readonly Tok[], tables: ReadonlyMap<string, ResolvedTableMeta>) {
  const roots = new Set<string>()
  for (const { path } of tables.values()) {
    roots.add(path[0].toLowerCase())
    roots.add(path[1].toLowerCase())
  }
  type Names = Map<string, { first: number, last: number }>
  const nested = new Map<number, Names>()
  let names: Names = new Map()
  let depth = 0
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]
    if (isPunct(tok, '(')) depth++
    else if (isPunct(tok, ')')) depth--
    else if (!depth && isPunct(tok, ';')) names = new Map()
    else if (depth && isWord(tok, 'SELECT')) nested.set(tok.start, names)
    else if (isName(tok)) {
      // An explicit alias replaces the implicit name of a table or field path.
      const path = isPunct(toks[i + 1], '.', '-') || tok.kind === 'quotedIdentifier' ? readTableName(toks, i, toks.length) : undefined
      if (path) i = path.next - 1
      if (isWord(toks[i + 1], 'AS')) continue
      const leaf = (path?.parts.at(-1) ?? tok.text).toLowerCase()
      if (!roots.has(leaf)) continue
      const use = names.get(leaf)
      if (use) use.last = tok.start
      else names.set(leaf, { first: tok.start, last: tok.start })
    }
  }
  return nested
}

function sourceMatchesQualifier(source: StarFromSource, qualifier: string): boolean {
  const low = qualifier.toLowerCase()
  if (source.alias && source.alias.toLowerCase() === low) return true
  if (source.refName && source.refName.toLowerCase() === low) return true
  if (source.kind === 'object' && source.parts.at(-1)?.toLowerCase() === low) return true
  return false
}

function isStructWildcardStar(star: StarTarget, metaByKey: ReadonlyMap<string, ResolvedTableMeta>, defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>): boolean {
  if (!star.qualifier || star.qualifier.length === 0) return false
  if (star.qualifier.length > 1) return true
  const qual = star.qualifier[0]
  // If any FROM source matches this qualifier as alias or table name, it is a table wildcard (`t.*`).
  if (star.sources.some(src => sourceMatchesQualifier(src, qual))) return false
  // Otherwise, check if it matches a column name on any resolved source (or has no matching source at all -> struct wildcard).
  const low = qual.toLowerCase()
  for (const src of star.sources) {
    if (src.kind !== 'object') continue
    const path = resolveTablePath(src.parts, defaults)
    const meta = path ? metaByKey.get(starPathKey(path)) : undefined
    if (meta?.columnNames.has(low)) return true
  }
  return true
}

function indexPredicatesByColumn(block: QueryBlockInfo): Map<string, PredicateRef[]> {
  const byCol = new Map<string, PredicateRef[]>()
  const add = (ref: PredicateRef) => {
    const key = ref.column.toLowerCase()
    let list = byCol.get(key)
    if (!list) { list = []; byCol.set(key, list) }
    list.push(ref)
  }
  for (const ref of block.predicateRefs) add(ref)
  for (const ref of block.outerPredicateRefs) add(ref)
  return byCol
}

function matchesSourceFilter(
  source: BlockTableSource,
  resolvedPath: readonly [string, string, string],
  predsByCol: ReadonlyMap<string, readonly PredicateRef[]>,
  colLower: string
): PredicateRef | undefined {
  const refs = predsByCol.get(colLower)
  if (!refs) return undefined
  const aliasLower = source.alias?.toLowerCase()
  const projectLower = resolvedPath[0].toLowerCase()
  const datasetLower = resolvedPath[1].toLowerCase()
  const tableLower = resolvedPath[2].toLowerCase()
  for (const ref of refs) {
    const qParts = ref.qualifierParts
    if (!qParts || qParts.length === 0) return ref
    if (qParts.length === 1) {
      const q = qParts[0].toLowerCase()
      if ((aliasLower && q === aliasLower) || (!aliasLower && q === tableLower)) return ref
    } else if (!aliasLower && qParts.length === 2) {
      if (qParts[0].toLowerCase() === datasetLower && qParts[1].toLowerCase() === tableLower) return ref
    } else if (!aliasLower && qParts.length === 3) {
      if (qParts[0].toLowerCase() === projectLower && qParts[1].toLowerCase() === datasetLower && qParts[2].toLowerCase() === tableLower) return ref
    }
  }
  return undefined
}

const EMPTY_RESULT: CostHygieneAnalysisResult = { hints: [], totalHints: 0, truncated: false }

/**
 * Analyzes a GoogleSQL script against Varia's cached `language.lookup` metadata (0 bytes billed) and returns bounded
 * cost-hygiene hints (capped at `COST_HYGIENE_MAX_HINTS` with exact `totalHints` for explicit truncation UI) for:
 * 1. Unfiltered partitioned tables (`requirePartitionFilter === true`, or partitioned tables `>= 100 MiB`)
 * 2. `SELECT *` on wide tables (`>= 15` top-level columns AND `>= 50 MiB`), reusing `expand-star.ts` and skipping struct wildcards
 * 3. Non-leading clustering column filters (`clusterCols[1..]` filtered while omitting `clusterCols[0]`).
 * `uncertain` names the defaults that may no longer hold: a table only they can place is not checked, and says so (`limited`).
 */
export async function analyzeBigQueryCostHygieneResult(
  sql: string,
  defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>,
  lookup: IndexLookup,
  uncertain?: Pick<ExpandStarDefaults, 'project' | 'dataset'>
): Promise<CostHygieneAnalysisResult> {
  if (!sql.trim()) return EMPTY_RESULT

  const toks = tokenize(sql)
  if (toks.length === 0) return EMPTY_RESULT
  const match = buildParenMatch(toks)

  // Split statements by top-level `;` and analyze every query block under COST_HYGIENE_MAX_BLOCKS.
  const ctx: AnalysisContext = { blocks: [], nodes: [] }
  const editableStatements: TextSpan[] = []
  let stmtStart = 0
  let readsOnly = true
  const statement = (end: number) => {
    const previous = ctx.blocks.length
    analyzeRange(toks, match, stmtStart, end, EMPTY_CTE_SCOPE, ctx)
    // Even a fully qualified table may have been replaced by earlier DDL or a procedure.
    // Keep analyzing the script for warnings, but only grant shortcuts in a read-only prefix.
    readsOnly &&= isWord(toks[stmtStart], 'SELECT', 'WITH', 'FROM')
    if (!readsOnly || ctx.blocks.length === previous) return
    // The advisory parser does not decode GoogleSQL hex, octal or Unicode escapes.
    // A different table or an outer alias can share the spelling it approximates.
    for (let i = stmtStart; i < end; i++) {
      if (toks[i].kind === 'quotedIdentifier' && toks[i].text.includes('\\')) return
    }
    editableStatements.push({ start: toks[stmtStart].start, end: (toks[end] ?? toks[end - 1]).end })
  }
  for (let i = 0; i < toks.length; i++) {
    if (isPunct(toks[i], '(')) { i = match[i] >= 0 ? match[i] : toks.length; continue }
    if (isPunct(toks[i], ';')) {
      if (i > stmtStart) statement(i)
      stmtStart = i + 1
      if (ctx.blocks.length >= COST_HYGIENE_MAX_BLOCKS) break
    }
  }
  if (stmtStart < toks.length && ctx.blocks.length < COST_HYGIENE_MAX_BLOCKS) {
    statement(toks.length)
  }
  propagateOuterPredicates(ctx.nodes)
  const { blocks } = ctx
  // Only now are the range variables of every enclosing block known: a SELECT list comes before its FROM.
  for (const block of blocks) {
    if (block.sources.some(({ outer }) => outer && hasRange(outer.ranges, outer.name)))
      block.sources = block.sources.filter(({ outer }) => !outer || !hasRange(outer.ranges, outer.name))
  }

  // Reuse QOL-08's `findStarsInQuery` for accurate `SELECT *` / `alias.*` / `EXCEPT` / `REPLACE` detection.
  const candidates = findStarsInQuery(sql, 'bigquery')
  const visits = new Map<StarTarget['block'], number>()
  for (const star of candidates) visits.set(star.block, (visits.get(star.block) ?? 0) + star.sources.length)
  // Omit the entire over-budget block so an unrelated statement can still receive advice.
  const stars = candidates.filter(star => visits.get(star.block)! <= MAX_STAR_SOURCE_VISITS)

  // Collect all unique 3-part table paths to resolve from the index (bounded).
  const uniquePaths = new Map<string, readonly [string, string, string]>()
  let limited = false
  const addPath = (parts: readonly string[]) => {
    if (uniquePaths.size >= COST_HYGIENE_MAX_TABLES) return
    const resolved = resolveTablePath(parts, defaults)
    if (!resolved) {
      // These two name no dataset: a temporary table, which has no other name, and views that get no hints.
      const ownPlace = parts.length === 2 && /^(?:_SESSION|INFORMATION_SCHEMA)$/i.test(parts[0])
      if (!ownPlace && uncertain && resolveTablePath(parts, uncertain)) limited = true
      return
    }
    const key = starPathKey(resolved)
    if (!uniquePaths.has(key)) uniquePaths.set(key, resolved)
  }
  for (const block of blocks) {
    for (const source of block.sources) addPath(source.parts)
  }
  for (const star of stars) {
    for (const source of star.sources) {
      if (source.kind === 'object') addPath(source.parts)
    }
  }
  const nothing: CostHygieneAnalysisResult = limited ? { ...EMPTY_RESULT, limited } : EMPTY_RESULT
  if (uniquePaths.size === 0) return nothing

  // Batch `language.lookup` requests in chunks of `languageLookupLimits.requests` (16).
  const entries = [...uniquePaths.entries()]
  const metaByKey = new Map<string, ResolvedTableMeta>()
  for (let offset = 0; offset < entries.length; offset += languageLookupLimits.requests) {
    const chunk = entries.slice(offset, offset + languageLookupLimits.requests)
    const requests: LanguageLookupPath[] = chunk.map(([, path]) => ({ path: [...path], limit: languageLookupLimits.items }))
    const answers = await lookup(requests)
    if (!answers) continue
    for (let idx = 0; idx < chunk.length; idx++) {
      const [key, path] = chunk[idx]
      const answer: LanguageLookupAnswer | undefined = answers[idx]
      const obj = answer?.object
      if (!obj || !matchesStarPath(path, answer, 'bigquery') || obj.kind === 'bqRoutine' || obj.kind === 'bqModel') continue
      const topLevelNames = new Set<string>()
      const roots = new Set<string>()
      for (const item of answer.items) {
        if (item.kind !== 'bqColumn') continue
        const top = item.name.includes('.') ? item.name.slice(0, item.name.indexOf('.')) : item.name
        topLevelNames.add(top.toLowerCase())
        if (top === item.name) roots.add(top.toLowerCase())
      }
      const displayName = defaults.project && path[0].toLowerCase() === defaults.project.toLowerCase()
        ? `${path[1]}.${path[2]}`
        : `${path[0]}.${path[1]}.${path[2]}`
      metaByKey.set(key, {
        path,
        displayName,
        object: obj,
        editable: answer.state === 'ready' && !answer.truncated && obj.detailed && !obj.columnsCut &&
          !obj.ambiguous && !obj.shards && !path[2].endsWith('*') && path[1].toUpperCase() !== '_SESSION' &&
          roots.size > 0 && roots.size === topLevelNames.size,
        topLevelColumnCount: topLevelNames.size,
        columnNames: topLevelNames
      })
    }
  }

  if (metaByKey.size === 0) return nothing

  const blockHints: CostHygieneHint[] = []
  const starHints: CostHygieneHint[] = []
  const seen = new Set<string>()
  let totalHints = 0
  const pushHint = (bucket: CostHygieneHint[], hint: CostHygieneHint) => {
    const dedupeKey = `${hint.code}:${hint.span.start}:${hint.span.end}:${hint.tableName}`
    if (seen.has(dedupeKey)) return
    if (seen.size < 20_000) seen.add(dedupeKey)
    totalHints++
    if (bucket.length < COST_HYGIENE_MAX_HINTS) bucket.push(hint)
  }

  // 1 & 3. Partition filter & clustering prefix checks per query block.
  for (const block of blocks) {
    let predsByCol: Map<string, PredicateRef[]> | undefined
    for (const source of block.sources) {
      const path = resolveTablePath(source.parts, defaults)
      if (!path) continue
      const meta = metaByKey.get(starPathKey(path))
      if (!meta) continue
      const { object: obj, displayName } = meta
      const partCol = parsePartitionColumn(obj.partitioning)
      const bytes = obj.bytes ?? 0
      const isWildcard = path[2].endsWith('*') || !!obj.shards

      // Rule 1: Unfiltered partitioned table.
      const needsPartitionHint = obj.requirePartitionFilter === true
        || (partCol !== undefined && bytes >= COST_HYGIENE_PARTITION_MIN_BYTES)
      if (needsPartitionHint) {
        predsByCol ??= indexPredicatesByColumn(block)
        const acceptedCols = new Set<string>()
        if (partCol) acceptedCols.add(partCol.toLowerCase())
        if (!partCol || partCol.toLowerCase() === '_partitiontime') {
          acceptedCols.add('_partitiontime')
          acceptedCols.add('_partitiondate')
        }
        if (isWildcard) acceptedCols.add('_table_suffix')

        let hasFilter = false
        for (const col of acceptedCols) {
          if (matchesSourceFilter(source, path, predsByCol, col)) { hasFilter = true; break }
        }
        if (!hasFilter) {
          const targetCol = partCol ?? '_PARTITIONDATE'
          const sizeNote = bytes > 0 ? ` (${formatBytes(bytes)})` : ''
          const message = obj.requirePartitionFilter === true
            ? (block.hasOuterWhere
              ? `Table \`${displayName}\` requires a partition filter on \`${targetCol}\` (check outer query filter).`
              : `Table \`${displayName}\` requires a partition filter on \`${targetCol}\`.`)
            : `Partitioned table \`${displayName}\`${sizeNote} has no filter on \`${targetCol}\`.`
          const detail = obj.requirePartitionFilter === true
            ? (block.hasOuterWhere
              ? `BigQuery requires a WHERE/ON predicate that prunes \`${targetCol}\` on \`${displayName}\`. An outer WHERE predicate exists, which may satisfy this if BigQuery pushes it down.`
              : `BigQuery will reject queries on \`${displayName}\` unless a WHERE/ON predicate filters \`${targetCol}\`.`)
            : `Adding a WHERE/ON filter on \`${targetCol}\` prunes partitions and reduces bytes scanned.`
          pushHint(blockHints, {
            code: 'unfiltered-partition',
            severity: 'info',
            message,
            detail,
            span: source.span,
            tableName: displayName,
            column: targetCol
          })
        }
      }

      // Rule 3: Non-leading clustering column filter.
      const clusterCols = parseClusteringColumns(obj.clustering)
      if (clusterCols.length >= 2) {
        predsByCol ??= indexPredicatesByColumn(block)
        const leading = clusterCols[0]
        const leadFiltered = !!matchesSourceFilter(source, path, predsByCol, leading.toLowerCase())
        if (!leadFiltered) {
          for (let c = 1; c < clusterCols.length; c++) {
            const nonLeading = clusterCols[c]
            const ref = matchesSourceFilter(source, path, predsByCol, nonLeading.toLowerCase())
            if (ref) {
              pushHint(blockHints, {
                code: 'clustering-prefix',
                severity: 'hint',
                message: `Filters clustering column \`${nonLeading}\` without leading column \`${leading}\` on \`${displayName}\`.`,
                detail: `BigQuery clusters \`${displayName}\` by (${clusterCols.join(', ')}). Filtering leading column \`${leading}\` improves block pruning.`,
                span: ref.span,
                tableName: displayName,
                column: nonLeading,
                leadingColumn: leading
              })
              break
            }
          }
        }
      }
    }
  }

  // 2. `SELECT *` on wide tables (reusing QOL-08's `findStarsInQuery`, skipping struct wildcards).
  // SET and temporary DDL can change what a short table name denotes across the entire script.
  const changesDefaults = stars.length > 0 && toks.some(t => isWord(t, 'SET', 'CREATE', 'DROP', 'ALTER', 'EXECUTE', 'CALL'))
  const nested = stars.length && toks.some(t => isPunct(t, '(')) ? nestedRangeNames(toks, metaByKey) : undefined
  for (const star of stars) {
    if (isStructWildcardStar(star, metaByKey, defaults)) continue
    const targetSources = selectedStarSources(star, 'bigquery')
    if (!targetSources) continue
    const usesDefaults = star.sources.some(src => src.kind === 'object' && src.parts.length < 3)
    // A wide table is enough for the warning, but an editor edit needs the whole selected shape.
    // For t.* rule out a same-named STRUCT field in every input before treating t as an alias.
    const qualifier = star.qualifier?.[0]?.toLowerCase()
    const ranges = new Set<string>()
    const editable = !star.inExists && !(usesDefaults && changesDefaults) && supportsBigQueryStarShape(star, targetSources) && star.sources.every(src => {
      if (src.kind !== 'object') return false
      // A preceding range variable can make sales.items an implicit UNNEST even when a
      // catalog table has exactly that path. Its columns cannot authorize a replacement.
      if (src.parts.length > 1) {
        const root = src.parts[0].toLowerCase()
        const use = nested?.get(star.blockSpan.start)?.get(root)
        if (ranges.has(root) || use && (use.first < star.blockSpan.start || use.last >= star.blockSpan.end)) return false
      }
      ranges.add(src.refName.toLowerCase())
      const path = resolveTablePath(src.parts, defaults)
      const meta = path && metaByKey.get(starPathKey(path))
      return meta?.editable && (!qualifier || !meta.columnNames.has(qualifier))
    })
    for (const src of targetSources) {
      if (src.kind !== 'object') continue
      const path = resolveTablePath(src.parts, defaults)
      if (!path) continue
      const meta = metaByKey.get(starPathKey(path))
      if (!meta) continue
      const bytes = meta.object.bytes ?? 0
      if (meta.topLevelColumnCount >= COST_HYGIENE_WIDE_TABLE_MIN_COLUMNS && bytes >= COST_HYGIENE_WIDE_TABLE_MIN_BYTES) {
        const starExpr = star.qualifier ? `SELECT ${star.label}` : 'SELECT *'
        const owner = editable && starHints.length < COST_HYGIENE_MAX_HINTS &&
          editableStatements.find(s => s.start <= star.span.start && s.end >= star.span.end)
        pushHint(starHints, {
          code: 'select-star-wide',
          severity: 'hint',
          message: `\`${starExpr}\` on wide table \`${meta.displayName}\` (${meta.topLevelColumnCount} columns, ${formatBytes(bytes)}).`,
          detail: 'BigQuery stores data by column. Selecting only the columns you need reduces bytes scanned.',
          editorDetail: 'Use Quick Fix to expand.',
          span: star.span,
          tableName: meta.displayName,
          starLabel: star.label,
          ...owner && { starSite: { ...owner, qualified: !!star.qualifier, usesDefaults } }
        })
      }
    }
  }

  const merged = starHints.length === 0 ? blockHints : blockHints.length === 0 ? starHints : [...blockHints, ...starHints]
  merged.sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end)
  const hints = merged.length > COST_HYGIENE_MAX_HINTS ? merged.slice(0, COST_HYGIENE_MAX_HINTS) : merged
  return { hints, totalHints, truncated: totalHints > hints.length, ...limited ? { limited } : {} }
}

/** Convenience wrapper returning the bounded hint list from `analyzeBigQueryCostHygieneResult`. */
export async function analyzeBigQueryCostHygiene(
  sql: string,
  defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>,
  lookup: IndexLookup
): Promise<readonly CostHygieneHint[]> {
  return (await analyzeBigQueryCostHygieneResult(sql, defaults, lookup)).hints
}
