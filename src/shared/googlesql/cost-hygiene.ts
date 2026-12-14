import { formatBytes } from '../bigquery/cost'
import { findStarsInQuery, type ExpandStarDefaults, type StarFromSource, type StarTarget } from '../completion/expand-star'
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

export type CostHygieneHintCode = 'unfiltered-partition' | 'select-star-wide' | 'clustering-prefix'

export interface CostHygieneHint {
  readonly code: CostHygieneHintCode
  readonly severity: 'info' | 'hint'
  readonly message: string
  readonly detail: string
  readonly span: TextSpan
  readonly tableName: string
  readonly column?: string
  readonly leadingColumn?: string
  readonly starLabel?: string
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
}

interface PredicateRef {
  readonly qualifierParts?: readonly string[]
  readonly column: string
  readonly span: TextSpan
}

interface QueryBlockInfo {
  readonly sources: readonly BlockTableSource[]
  readonly predicateRefs: readonly PredicateRef[]
  readonly outerPredicateRefs: PredicateRef[]
  /** True when this block sits inside a CTE or derived subquery whose outer query has a WHERE/ON predicate. */
  hasOuterWhere: boolean
}

const RESERVED: ReadonlySet<string> = new Set(googleSqlReservedKeywords)
const JOIN_WORDS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER'])
const FROM_END = new Set(['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'SET', 'SELECT', 'WHEN', 'OPTIONS', 'PIVOT', 'UNPIVOT', 'UNION', 'INTERSECT', 'EXCEPT'])
const PREDICATE_END = new Set(['GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT', 'SET', 'WHEN', 'VALUES', 'RETURNING'])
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
    out.push({ ...tok, text, upper: tok.kind === 'word' ? text.toUpperCase() : '' })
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

function isAliasTok(tok: Tok | undefined): boolean {
  if (!tok) return false
  if (tok.kind === 'quotedIdentifier') return true
  if (tok.kind !== 'word') return false
  return !RESERVED.has(tok.upper) && !NOT_ALIAS_WORDS.has(tok.upper)
}

function skipModifiers(toks: readonly Tok[], at: number, end: number, match: Int32Array): number {
  let i = at
  while (i < end) {
    if (isWord(toks[i], 'FOR') && isWord(toks[i + 1], 'SYSTEM_TIME')) {
      i += 2
      while (i < end && !isPunct(toks[i], ',', ')') && !JOIN_WORDS.has(toks[i].upper) && !FROM_END.has(toks[i].upper) && !isWord(toks[i], 'ON', 'USING', 'AS')) {
        if (isPunct(toks[i], '(')) { i = match[i] >= 0 ? match[i] + 1 : end; continue }
        i++
      }
      continue
    }
    if (isWord(toks[i], 'TABLESAMPLE', 'PIVOT', 'UNPIVOT')) {
      i++
      if (i < end && toks[i].kind === 'word') i++
      if (i < end && isPunct(toks[i], '(')) i = match[i] >= 0 ? match[i] + 1 : end
      continue
    }
    break
  }
  return i
}

/** Collects column references inside a pruning predicate token range (WHERE / ON / USING), without descending into subqueries. */
function collectPredicateRefs(
  toks: readonly Tok[],
  match: Int32Array,
  from: number,
  end: number,
  out: PredicateRef[],
  blocks: QueryBlockInfo[],
  ctes: ReadonlySet<string>,
  cteBlockMap: ReadonlyMap<string, readonly QueryBlockInfo[]>
): void {
  let i = from
  while (i < end) {
    const tok = toks[i]
    if (isPunct(tok, '(')) {
      const close = match[i]
      if (close > i && close < end) {
        const first = toks[i + 1]
        if (isWord(first, 'SELECT', 'WITH')) {
          analyzeRange(toks, match, i + 1, close, ctes, blocks, cteBlockMap)
        } else {
          collectPredicateRefs(toks, match, i + 1, close, out, blocks, ctes, cteBlockMap)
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
  outerCtes: ReadonlySet<string>,
  blocks: QueryBlockInfo[],
  outerCteBlocks: ReadonlyMap<string, readonly QueryBlockInfo[]> = new Map()
): readonly QueryBlockInfo[] {
  if (from >= end) return []
  let i = from
  const ctes = new Set(outerCtes)
  const cteBlockMap = new Map<string, readonly QueryBlockInfo[]>(outerCteBlocks)
  const rangeStart = blocks.length
  const nestedFromRange: QueryBlockInfo[] = []

  // Parse leading WITH [RECURSIVE] cte AS (...), ...
  if (isWord(toks[i], 'WITH')) {
    i++
    if (i < end && isWord(toks[i], 'RECURSIVE')) i++
    while (i < end && isName(toks[i])) {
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
      const bodyCtes = new Set(ctes)
      bodyCtes.add(cteName)
      const cteBodyBlocks = analyzeRange(toks, match, bodyOpen + 1, bodyClose, bodyCtes, blocks, cteBlockMap)
      ctes.add(cteName)
      cteBlockMap.set(cteName, cteBodyBlocks)
      i = bodyClose + 1
      if (i < end && isPunct(toks[i], ',')) { i++; continue }
      break
    }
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

  for (const [sFrom, sEnd] of segments) {
    if (sFrom >= sEnd) continue
    const transitive = analyzeSingleBlock(toks, match, sFrom, sEnd, ctes, blocks, cteBlockMap)
    for (const blk of transitive) nestedFromRange.push(blk)
  }
  const ownBlocks = blocks.slice(rangeStart)
  if (nestedFromRange.length === 0) return ownBlocks
  const seen = new Set<QueryBlockInfo>(ownBlocks)
  for (const blk of nestedFromRange) seen.add(blk)
  return [...seen]
}

function analyzeSingleBlock(
  toks: readonly Tok[],
  match: Int32Array,
  from: number,
  end: number,
  ctes: ReadonlySet<string>,
  blocks: QueryBlockInfo[],
  cteBlockMap: ReadonlyMap<string, readonly QueryBlockInfo[]>
): readonly QueryBlockInfo[] {
  const sources: BlockTableSource[] = []
  const predicateRefs: PredicateRef[] = []
  const referencedNested: { readonly alias?: string; readonly cteName?: string; readonly childBlocks: readonly QueryBlockInfo[] }[] = []
  const lead = toks[from]

  const addObjectSource = (read: { parts: string[]; next: number; span: TextSpan }): number => {
    let next = skipModifiers(toks, read.next, end, match)
    let alias: string | undefined
    if (next + 1 < end && isWord(toks[next], 'AS') && isName(toks[next + 1])) {
      alias = partsOf(toks[next + 1]).at(-1)
      next += 2
    } else if (next < end && isAliasTok(toks[next])) {
      alias = partsOf(toks[next]).at(-1)
      next++
    }
    next = skipModifiers(toks, next, end, match)
    const isCte = read.parts.length === 1 && ctes.has(read.parts[0].toLowerCase())
    if (isCte) {
      const cteName = read.parts[0].toLowerCase()
      const childBlocks = cteBlockMap.get(cteName)
      if (childBlocks?.length) referencedNested.push({ alias, cteName, childBlocks })
    } else if (!(next < end && isPunct(toks[read.next], '('))) {
      const refName = alias ?? read.parts[read.parts.length - 1]
      sources.push({ parts: read.parts, alias, refName, span: read.span })
    }
    return next
  }

  let i = from
  // Handle DML target: DELETE [FROM] tbl, UPDATE tbl, MERGE [INTO] tbl
  if (isWord(lead, 'DELETE', 'UPDATE', 'MERGE')) {
    let at = from + 1
    if (at < end && isWord(toks[at], 'FROM', 'INTO')) at++
    const read = readTableName(toks, at, end)
    if (read) i = addObjectSource(read)
  }

  while (i < end) {
    const tok = toks[i]
    if (isPunct(tok, '(')) {
      const close = match[i]
      if (close > i && close < end) {
        if (isWord(toks[i + 1], 'SELECT', 'WITH')) analyzeRange(toks, match, i + 1, close, ctes, blocks, cteBlockMap)
        i = close + 1
        continue
      }
    }

    if (isWord(tok, 'FROM') || (isWord(tok, 'USING') && isWord(lead, 'MERGE'))) {
      const isMergeUsing = isWord(tok, 'USING')
      i++
      while (i < end) {
        const cur = toks[i]
        if (cur.kind === 'word' && (FROM_END.has(cur.upper) || cur.upper === 'FROM')) break
        if (isPunct(cur, ',') || (cur.kind === 'word' && JOIN_WORDS.has(cur.upper))) { i++; continue }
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
              if (JOIN_WORDS.has(t.upper) || FROM_END.has(t.upper) || t.upper === 'FROM') break
            }
            if (isPunct(t, ',')) break
            onEnd++
          }
          collectPredicateRefs(toks, match, onStart, onEnd, predicateRefs, blocks, ctes, cteBlockMap)
          i = onEnd
          continue
        }
        if (isWord(cur, 'USING') && !isMergeUsing && i + 1 < end && isPunct(toks[i + 1], '(')) {
          const open = i + 1
          const close = match[open]
          if (close > open && close < end) {
            collectPredicateRefs(toks, match, open + 1, close, predicateRefs, blocks, ctes, cteBlockMap)
            i = close + 1
            continue
          }
        }
        if (isPunct(cur, '(')) {
          const close = match[i]
          if (close > i && close < end) {
            let derivedBlocks: readonly QueryBlockInfo[] = []
            if (isWord(toks[i + 1], 'SELECT', 'WITH')) {
              derivedBlocks = analyzeRange(toks, match, i + 1, close, ctes, blocks, cteBlockMap)
            }
            i = close + 1
            let derivedAlias: string | undefined
            if (i + 1 < end && isWord(toks[i], 'AS') && isName(toks[i + 1])) {
              derivedAlias = partsOf(toks[i + 1]).at(-1)
              i += 2
            } else if (i < end && isAliasTok(toks[i])) {
              derivedAlias = partsOf(toks[i]).at(-1)
              i++
            }
            if (derivedBlocks.length > 0) {
              referencedNested.push({ alias: derivedAlias, childBlocks: derivedBlocks })
            }
            if (isMergeUsing) break
            continue
          }
        }
        if (isWord(cur, 'UNNEST') && i + 1 < end && isPunct(toks[i + 1], '(')) {
          const close = match[i + 1]
          i = close >= 0 && close < end ? close + 1 : end
          if (i + 1 < end && isWord(toks[i], 'AS') && isName(toks[i + 1])) i += 2
          else if (i < end && isAliasTok(toks[i])) i++
          if (isMergeUsing) break
          continue
        }
        const read = readTableName(toks, i, end)
        if (read) {
          i = addObjectSource(read)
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
      collectPredicateRefs(toks, match, onStart, onEnd, predicateRefs, blocks, ctes, cteBlockMap)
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
        collectPredicateRefs(toks, match, andPos + 1, thenPos, predicateRefs, blocks, ctes, cteBlockMap)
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
        clauseEnd++
      }
      collectPredicateRefs(toks, match, clauseStart, clauseEnd, predicateRefs, blocks, ctes, cteBlockMap)
      i = clauseEnd
      continue
    }

    i++
  }

  // Push down outer WHERE/ON predicates into referenced CTEs and derived subqueries.
  const transitiveNested: QueryBlockInfo[] = []
  if (referencedNested.length > 0) {
    for (const nested of referencedNested) {
      const aliasLow = nested.alias?.toLowerCase()
      const cteLow = nested.cteName
      for (const child of nested.childBlocks) {
        transitiveNested.push(child)
        if (predicateRefs.length > 0) {
          child.hasOuterWhere = true
          for (const ref of predicateRefs) {
            const qParts = ref.qualifierParts
            const matchesNested = !qParts || qParts.length === 0
              || (qParts.length === 1 && (
                (aliasLow !== undefined && qParts[0].toLowerCase() === aliasLow)
                || (aliasLow === undefined && cteLow !== undefined && qParts[0].toLowerCase() === cteLow)
              ))
            if (matchesNested) {
              child.outerPredicateRefs.push({ column: ref.column, span: ref.span })
            }
          }
        }
      }
    }
  }

  if (sources.length > 0) {
    blocks.push({ sources, predicateRefs, outerPredicateRefs: [], hasOuterWhere: false })
  }
  return transitiveNested
}

function resolveTablePath(parts: readonly string[], defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>): readonly [string, string, string] | undefined {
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
  readonly columnNames: ReadonlySet<string>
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
    const meta = path ? metaByKey.get(path.join('\u0000').toLowerCase()) : undefined
    if (meta?.columnNames.has(low)) return true
  }
  return true
}

function matchesSourceFilter(
  source: BlockTableSource,
  resolvedPath: readonly [string, string, string],
  refs: readonly PredicateRef[],
  colLower: string
): PredicateRef | undefined {
  const aliasLower = source.alias?.toLowerCase()
  const projectLower = resolvedPath[0].toLowerCase()
  const datasetLower = resolvedPath[1].toLowerCase()
  const tableLower = resolvedPath[2].toLowerCase()
  for (const ref of refs) {
    if (ref.column.toLowerCase() !== colLower) continue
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

/**
 * Analyzes a GoogleSQL script against Varia's cached `language.lookup` metadata (0 bytes billed) and emits calm
 * cost-hygiene hints for:
 * 1. Unfiltered partitioned tables (`requirePartitionFilter === true`, or partitioned tables `>= 100 MiB`)
 * 2. `SELECT *` on wide tables (`>= 15` top-level columns AND `>= 50 MiB`), reusing `expand-star.ts` and skipping struct wildcards
 * 3. Non-leading clustering column filters (`clusterCols[1..]` filtered while omitting `clusterCols[0]`).
 */
export async function analyzeBigQueryCostHygiene(
  sql: string,
  defaults: Pick<ExpandStarDefaults, 'project' | 'dataset'>,
  lookup: IndexLookup
): Promise<readonly CostHygieneHint[]> {
  if (!sql.trim()) return []

  const toks = tokenize(sql)
  if (toks.length === 0) return []
  const match = buildParenMatch(toks)

  // Split statements by top-level `;` and analyze every query block.
  const blocks: QueryBlockInfo[] = []
  let stmtStart = 0
  for (let i = 0; i < toks.length; i++) {
    if (isPunct(toks[i], '(')) { i = match[i] >= 0 ? match[i] : toks.length; continue }
    if (isPunct(toks[i], ';')) {
      if (i > stmtStart) analyzeRange(toks, match, stmtStart, i, new Set(), blocks)
      stmtStart = i + 1
    }
  }
  if (stmtStart < toks.length) analyzeRange(toks, match, stmtStart, toks.length, new Set(), blocks)

  // Reuse QOL-08's `findStarsInQuery` for accurate `SELECT *` / `alias.*` / `EXCEPT` / `REPLACE` detection.
  const stars = findStarsInQuery(sql, 'bigquery')

  // Collect all unique 3-part table paths to resolve from the index (bounded).
  const uniquePaths = new Map<string, readonly [string, string, string]>()
  const addPath = (parts: readonly string[]) => {
    if (uniquePaths.size >= COST_HYGIENE_MAX_TABLES) return
    const resolved = resolveTablePath(parts, defaults)
    if (!resolved) return
    const key = resolved.join('\u0000').toLowerCase()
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
  if (uniquePaths.size === 0) return []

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
      if (!obj || obj.kind === 'bqRoutine' || obj.kind === 'bqModel') continue
      const topLevelNames = new Set<string>()
      for (const item of answer.items) {
        if (item.kind !== 'bqColumn') continue
        const top = item.name.includes('.') ? item.name.slice(0, item.name.indexOf('.')) : item.name
        topLevelNames.add(top.toLowerCase())
      }
      const displayName = defaults.project && path[0].toLowerCase() === defaults.project.toLowerCase()
        ? `${path[1]}.${path[2]}`
        : `${path[0]}.${path[1]}.${path[2]}`
      metaByKey.set(key, {
        path,
        displayName,
        object: obj,
        topLevelColumnCount: topLevelNames.size,
        columnNames: topLevelNames
      })
    }
  }

  if (metaByKey.size === 0) return []

  const hints: CostHygieneHint[] = []
  const seen = new Set<string>()
  const pushHint = (hint: CostHygieneHint) => {
    const dedupeKey = `${hint.code}:${hint.span.start}:${hint.span.end}:${hint.tableName}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    hints.push(hint)
  }

  // 1 & 3. Partition filter & clustering prefix checks per query block.
  for (const block of blocks) {
    for (const source of block.sources) {
      const path = resolveTablePath(source.parts, defaults)
      if (!path) continue
      const meta = metaByKey.get(path.join('\u0000').toLowerCase())
      if (!meta) continue
      const { object: obj, displayName } = meta
      const partCol = parsePartitionColumn(obj.partitioning)
      const bytes = obj.bytes ?? 0
      const isWildcard = path[2].endsWith('*') || !!obj.shards

      // Rule 1: Unfiltered partitioned table.
      const needsPartitionHint = obj.requirePartitionFilter === true
        || (partCol !== undefined && bytes >= COST_HYGIENE_PARTITION_MIN_BYTES)
      if (needsPartitionHint) {
        const acceptedCols = new Set<string>()
        if (partCol) acceptedCols.add(partCol.toLowerCase())
        if (!partCol || partCol.toLowerCase() === '_partitiontime') {
          acceptedCols.add('_partitiontime')
          acceptedCols.add('_partitiondate')
        }
        if (isWildcard) acceptedCols.add('_table_suffix')

        const allPredicates = block.outerPredicateRefs.length > 0
          ? [...block.predicateRefs, ...block.outerPredicateRefs]
          : block.predicateRefs

        let hasFilter = false
        for (const col of acceptedCols) {
          if (matchesSourceFilter(source, path, allPredicates, col)) { hasFilter = true; break }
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
          pushHint({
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
        const allPredicates = block.outerPredicateRefs.length > 0
          ? [...block.predicateRefs, ...block.outerPredicateRefs]
          : block.predicateRefs
        const leading = clusterCols[0]
        const leadFiltered = !!matchesSourceFilter(source, path, allPredicates, leading.toLowerCase())
        if (!leadFiltered) {
          for (let c = 1; c < clusterCols.length; c++) {
            const nonLeading = clusterCols[c]
            const ref = matchesSourceFilter(source, path, allPredicates, nonLeading.toLowerCase())
            if (ref) {
              pushHint({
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
  for (const star of stars) {
    if (isStructWildcardStar(star, metaByKey, defaults)) continue
    const targetSources = star.qualifier?.length === 1
      ? star.sources.filter(src => sourceMatchesQualifier(src, star.qualifier![0]))
      : star.sources
    for (const src of targetSources) {
      if (src.kind !== 'object') continue
      const path = resolveTablePath(src.parts, defaults)
      if (!path) continue
      const meta = metaByKey.get(path.join('\u0000').toLowerCase())
      if (!meta) continue
      const bytes = meta.object.bytes ?? 0
      if (meta.topLevelColumnCount >= COST_HYGIENE_WIDE_TABLE_MIN_COLUMNS && bytes >= COST_HYGIENE_WIDE_TABLE_MIN_BYTES) {
        const starExpr = star.qualifier ? `SELECT ${star.label}` : 'SELECT *'
        pushHint({
          code: 'select-star-wide',
          severity: 'hint',
          message: `\`${starExpr}\` on wide table \`${meta.displayName}\` (${meta.topLevelColumnCount} columns, ${formatBytes(bytes)}).`,
          detail: 'BigQuery stores data by column. Selecting only the columns you need reduces bytes scanned — use Quick Fix to expand.',
          span: star.span,
          tableName: meta.displayName,
          starLabel: star.label
        })
      }
    }
  }

  hints.sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end)
  return hints
}
