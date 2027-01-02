// GoogleSQL's light scope reader for completion and hover (docs/language-services.md, Completion from the index). It reads
// the statement around the caret from the scanner's tokens, not a full parse: query blocks by parentheses, set operations
// by UNION, INTERSECT and EXCEPT, each block's FROM items (tables with their aliases, subqueries, UNNEST, joins), its select
// list's column names, WITH queries, and the targets of UPDATE, DELETE, MERGE and INSERT. Text it does not understand gives
// fewer names, never an error. The model it fills is src/shared/completion/model.ts, which every engine shares.
import type { CompletionRead, CompletionSite, CompletionWord, CteScope, HoverRead, OpenBlocks, QueryScope, QueryShape, ScopeSource } from '../completion/model'
import { googleSqlReservedKeywords } from './catalog'
import { googleSqlCallContext, scanGoogleSql, type GoogleSqlToken } from './lexer'

interface Tok extends GoogleSqlToken { readonly text: string; readonly upper: string }

const reserved: ReadonlySet<string> = new Set(googleSqlReservedKeywords)
/** Words after which a name is a table or routine: FROM and JOIN, CALL, and the targets of DML and TABLE statements. */
const objectWords = new Set(['FROM', 'JOIN', 'UPDATE', 'DELETE', 'INTO', 'TABLE', 'MERGE', 'CALL'])
const joinWords = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER'])
const setWords = new Set(['UNION', 'INTERSECT', 'EXCEPT'])
/** Words that end a FROM clause at its block's level. */
const fromEnd = new Set(['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT', 'SET', 'SELECT', 'WHEN', 'OPTIONS', 'PIVOT', 'UNPIVOT', ...setWords])
/** Words that end a SELECT list at its block's level. */
const selectEnd = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT'])
const castCalls = new Set(['CAST', 'SAFE_CAST'])
/** Zero-based argument index that takes a date/time granularity part in GoogleSQL date/time functions. */
const datePartArgIndex: ReadonlyMap<string, number> = new Map([
  ['DATE_TRUNC', 1], ['DATETIME_TRUNC', 1], ['TIMESTAMP_TRUNC', 1], ['TIME_TRUNC', 1], ['LAST_DAY', 1],
  ['DATE_DIFF', 2], ['DATETIME_DIFF', 2], ['TIMESTAMP_DIFF', 2], ['TIME_DIFF', 2]
])
/** Tokens an expression can end with before an implicit alias (`'x' label`); a parenthesis (`COUNT(*) n`) shows at its block's level as its '('. */
const valueEnds: ReadonlySet<string> = new Set(['word', 'quotedIdentifier', 'string', 'number', 'parameter', 'systemVariable'])
/** Words after a FROM item that are not its alias. */
const notAliases = new Set(['PIVOT', 'UNPIVOT', 'OPTIONS', 'FOR', 'TABLESAMPLE', 'ON', 'USING', 'WITH'])
/** How deep the reader follows nested subqueries for their columns: past it a subquery gives none (keeps a keystroke cheap). */
export const readerLimits = { depth: 64 } as const

/** Date-part units accepted after `INTERVAL <expr>` inside `FOR SYSTEM_TIME AS OF` expressions. */
const intervalUnits = new Set(['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MILLISECOND', 'MICROSECOND'])
/** Clause/join keywords that end or follow a `FOR SYSTEM_TIME AS OF` expression rather than starting one. */
const timestampStopWords = new Set([...fromEnd, ...joinWords, 'FROM', 'ON', 'USING', 'AS', 'FOR', 'TABLESAMPLE'])
const unescapeQuoted = (part: string) => part.replace(/\\(.)/g, '$1')

/**
 * Returns the leading `domain:project` prefix inside a backticked identifier body (before any whitespace or `.` after `:`),
 * allowing an empty suffix right after `:` (`example.com:`) for completion at the project boundary.
 */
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

/** Splits a backticked identifier body on `.`, keeping a domain-scoped project (`example.com:my-proj`) as its first segment. */
function splitQuotedParts(body: string): string[] {
  const prefix = domainProjectPrefix(body)
  if (!prefix) return body.split('.').map(unescapeQuoted)
  const rest = body.slice(prefix.length)
  if (!rest) return [unescapeQuoted(prefix)]
  if (rest.startsWith('.')) return [unescapeQuoted(prefix), ...rest.slice(1).split('.').map(unescapeQuoted)]
  return body.split('.').map(unescapeQuoted)
}

/** A name token's parts: a word, or a quoted identifier's dotted path (`my-proj.sales.orders`), unescaped. */
function partsOf(token: Tok): string[] {
  if (token.kind === 'word') return [token.text]
  // An unclosed backtick runs to the end of the line: its name ends at the first space.
  const body = token.open ? token.text.slice(1).split(/\s/)[0] : token.text.slice(1, -1)
  return splitQuotedParts(body)
}
const isName = (token: Tok | undefined): token is Tok => !!token && (token.kind === 'word' || token.kind === 'quotedIdentifier')
const isWord = (token: Tok | undefined, a: string, b?: string, c?: string, d?: string) =>
  !!token && token.kind === 'word' && (token.upper === a || (b !== undefined && token.upper === b) || (c !== undefined && token.upper === c) || (d !== undefined && token.upper === d))
const isPunct = (token: Tok | undefined, a: string, b?: string, c?: string, d?: string) =>
  !!token && token.kind === 'punctuation' && (token.text === a || (b !== undefined && token.text === b) || (c !== undefined && token.text === c) || (d !== undefined && token.text === d))
/** A word an alias can be: an unreserved word, or a quoted identifier. */
const isAlias = (token: Tok | undefined) => !!token && (token.kind === 'quotedIdentifier' || (token.kind === 'word' && !reserved.has(token.upper)))

/** Pre-scanned GoogleSQL tokens with top-level semicolon indexes for O(log S) statement slicing. */
export interface GoogleSqlDocumentScan {
  readonly text: string
  readonly tokens: readonly GoogleSqlToken[]
  /** Token indexes in `tokens` that are top-level `;` punctuation tokens, in ascending order. */
  readonly semicolons: readonly number[]
}

let lastDocumentScan: GoogleSqlDocumentScan | undefined

const isSemicolonToken = (text: string, token: GoogleSqlToken): boolean =>
  token.kind === 'punctuation' && token.end - token.start === 1 && text.charCodeAt(token.start) === 59

/** Scans `text` once into a reusable `GoogleSqlDocumentScan` for completion, hover, and statement-source lookups. */
export function scanGoogleSqlDocument(text: string): GoogleSqlDocumentScan {
  const tokens = scanGoogleSql(text)
  const semicolons: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (isSemicolonToken(text, tokens[i])) semicolons.push(i)
  }
  const scan: GoogleSqlDocumentScan = { text, tokens, semicolons }
  lastDocumentScan = scan
  return scan
}

/** Binary search for the last index in `semicolons` whose token ends at or before `offset` (-1 if none). */
function lastSemicolonBefore(tokens: readonly GoogleSqlToken[], semicolons: readonly number[], offset: number): number {
  let lo = 0, hi = semicolons.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (tokens[semicolons[mid]].end <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return hi
}

/**
 * Incrementally updates `previous` after edits starting at `dirtyFrom` (the minimum changed character offset): keeps all
 * tokens up through the last top-level `;` at or before `dirtyFrom` and re-lexes only the tail from that boundary on.
 * Falls back to a full scan when `dirtyFrom` is non-finite or lies inside the first statement.
 */
export function updateGoogleSqlDocumentScan(previous: GoogleSqlDocumentScan, nextText: string, dirtyFrom: number): GoogleSqlDocumentScan {
  if (previous.text === nextText) return previous
  if (!Number.isFinite(dirtyFrom) || dirtyFrom <= 0 || previous.semicolons.length === 0) return scanGoogleSqlDocument(nextText)
  const semiPos = lastSemicolonBefore(previous.tokens, previous.semicolons, dirtyFrom)
  if (semiPos < 0) return scanGoogleSqlDocument(nextText)
  const lastSemiToken = previous.semicolons[semiPos]
  const resumeOffset = previous.tokens[lastSemiToken].end
  if (resumeOffset <= 0 || resumeOffset > nextText.length || nextText.charCodeAt(resumeOffset - 1) !== 59) {
    return scanGoogleSqlDocument(nextText)
  }
  const tail = scanGoogleSql(nextText.slice(resumeOffset))
  const prefixCount = lastSemiToken + 1
  const tokens: GoogleSqlToken[] = previous.tokens.slice(0, prefixCount)
  const semicolons: number[] = previous.semicolons.slice(0, semiPos + 1)
  for (let i = 0; i < tail.length; i++) {
    const raw = tail[i]
    const shifted: GoogleSqlToken = raw.open
      ? { kind: raw.kind, start: raw.start + resumeOffset, end: raw.end + resumeOffset, open: true }
      : { kind: raw.kind, start: raw.start + resumeOffset, end: raw.end + resumeOffset }
    const idx = prefixCount + i
    tokens.push(shifted)
    if (isSemicolonToken(nextText, shifted)) semicolons.push(idx)
  }
  const scan: GoogleSqlDocumentScan = { text: nextText, tokens, semicolons }
  lastDocumentScan = scan
  return scan
}

type LocalName = NonNullable<CompletionRead['localNames']>[number]
interface Declaration { readonly item: LocalName; readonly start: number; end: number }
const declarationsByScan = new WeakMap<GoogleSqlDocumentScan, Declaration[]>()

/** Use the existing token boundaries so comments, quoted SQL and future statements never supply names.
 * Index declarations once per scan. BEGIN ... END bounds a block's variables, not temporary functions. */
function scriptNames(doc: GoogleSqlDocumentScan, before: number): LocalName[] {
  if (!before) return []
  let declarations = declarationsByScan.get(doc)
  if (!declarations) {
    declarations = []
    const blocks: Declaration[][] = []
    const forLoops: (Declaration | undefined)[] = []
    let from = 0
    // An exception handler can start in the final, still unterminated statement.
    for (let i = 0; i <= doc.semicolons.length; i++) {
      const semi = doc.semicolons[i] ?? doc.tokens.length
      const statementStart = from ? doc.tokens[from - 1].end : 0
      let cursor = from
      from = semi + 1
      const take = (): Tok | undefined => {
        while (cursor < semi) {
          const token = doc.tokens[cursor++]
          if (token.kind === 'whitespace' || token.kind === 'comment') continue
          const text = doc.text.slice(token.start, token.end)
          return { ...token, text, upper: token.kind === 'word' ? text.toUpperCase() : '' }
        }
        return undefined
      }
      // A block can start after a label or a branch header in the same statement.
      const takeHead = (): Tok | undefined => {
        let token = take()
        while (isName(token)) {
          const saved = cursor
          if (isPunct(take(), ':')) { token = take(); continue }
          cursor = saved
          if (isWord(token, 'ELSE', 'LOOP', 'REPEAT')) { token = take(); continue }
          const loop = isWord(token, 'WHILE', 'FOR')
          if (!loop && !isWord(token, 'IF', 'ELSEIF', 'CASE', 'WHEN')) break
          const isFor = isWord(token, 'FOR')
          const variable = isFor ? take() : undefined
          const record = isName(variable) && isWord(take(), 'IN') ? partsOf(variable).join('.') : undefined
          cursor = saved
          // Skip THEN inside a CASE expression in the condition.
          let depth = 0
          while ((token = take())) {
            if (isPunct(token, '(') || isWord(token, 'CASE')) depth++
            else if (isPunct(token, ')') || isWord(token, 'END')) depth--
            else if (!depth && isWord(token, loop ? 'DO' : 'THEN')) break
          }
          if (isFor && token) {
            // DO and the first body query share a statement. Its input query cannot see the record.
            const local: Declaration | undefined = record
              ? { item: { name: record, kind: 'variable' }, start: token.end, end: Infinity } : undefined
            if (local) declarations!.push(local)
            forLoops.push(local)
          }
          token = take()
        }
        return token
      }
      let head = takeHead()
      if (isWord(head, 'EXCEPTION') && isWord(take(), 'WHEN') && isWord(take(), 'ERROR') && isWord(take(), 'THEN')) {
        // The handler shares the failed block's END but cannot see that block's variables.
        const block = blocks.at(-1)
        if (block) {
          for (const local of block) local.end = statementStart
          block.length = 0
        }
        head = takeHead()
      }
      while (isWord(head, 'BEGIN')) {
        head = takeHead()
        if (isWord(head, 'TRANSACTION')) break
        blocks.push([])
      }
      if (semi === doc.tokens.length) break
      if (isWord(head, 'END')) {
        const control = take()
        if (isWord(control, 'FOR')) {
          const local = forLoops.pop()
          if (local) local.end = statementStart
        } else if (!isWord(control, 'IF', 'LOOP', 'WHILE') && !isWord(control, 'CASE', 'REPEAT')) {
          for (const local of blocks.pop() ?? []) local.end = doc.tokens[semi].end
        }
        continue
      }
      const start = doc.tokens[semi].end
      if (isWord(head, 'DECLARE')) {
        do {
          const token = take()
          if (!isName(token)) break
          const local: Declaration = { item: { name: partsOf(token).join('.'), kind: 'variable' }, start, end: Infinity }
          declarations.push(local)
          blocks.at(-1)?.push(local)
        } while (isPunct(take(), ','))
      } else if (isWord(head, 'CREATE')) {
        let modifier = take()
        if (isWord(modifier, 'OR') && isWord(take(), 'REPLACE')) modifier = take()
        if (!isWord(modifier, 'TEMP', 'TEMPORARY') || !isWord(take(), 'FUNCTION')) continue
        const token = take()
        if (isName(token)) declarations.push({ item: { name: partsOf(token).join('.'), kind: 'function' }, start, end: Infinity })
      }
    }
    declarationsByScan.set(doc, declarations)
  }
  const names: LocalName[] = []
  for (const declaration of declarations) {
    if (declaration.start > before) break
    if (declaration.end > before) names.push(declaration.item)
  }
  return names
}

const pipeOperators = ['SELECT', 'EXTEND', 'SET', 'DROP', 'RENAME', 'AS', 'WHERE', 'AGGREGATE', 'DISTINCT',
  'JOIN', 'CALL', 'ORDER BY', 'LIMIT', 'UNION', 'INTERSECT', 'EXCEPT', 'TABLESAMPLE', 'WITH', 'PIVOT', 'UNPIVOT', 'MATCH_RECOGNIZE']
const pipeAt = (toks: readonly Tok[], at: number) =>
  isPunct(toks[at], '|') && isPunct(toks[at + 1], '>') && toks[at].end === toks[at + 1].start

/** Ordinary SELECT aliases are visible in GROUP BY, HAVING, QUALIFY and ORDER BY, outside
 * window clauses. Completed pipe stages already supply their columns through the scope. */
function outputNames(statement: Statement, open: number, first: number): LocalName[] {
  const { toks } = statement
  const query = statement.ancestors(open).find(block => statement.isQuery(block)) ?? -1
  const stage: Tok[] = []
  for (const at of statement.top(query)) {
    if (at >= first) break
    if (pipeAt(toks, at) || (isWord(toks[at], 'UNION', 'INTERSECT', 'EXCEPT') && !isPunct(toks[at + 1], '('))) {
      stage.length = 0
    } else if (!pipeAt(toks, at - 1)) stage.push(toks[at])
  }
  const select = stage.findIndex(token => isWord(token, 'SELECT'))
  if (select < 0 || !stage.slice(select + 1).some(t => isWord(t, 'ORDER', 'GROUP', 'HAVING', 'QUALIFY'))) return []
  const names = new Map<string, string>()
  for (let i = select + 2; i < stage.length; i++) {
    const token = stage[i], previous = stage[i - 1], next = stage[i + 1]
    if (selectEnd.has(token.upper)) break
    if (!isAlias(token) || (next && !isPunct(next, ',') && !selectEnd.has(next.upper))) continue
    if (isWord(previous, 'AS') || valueEnds.has(previous.kind) || isPunct(previous, '(')) {
      const name = partsOf(token).join('.')
      names.set(name.toLowerCase(), name)
    }
  }
  return Array.from(names.values(), name => ({ name, kind: 'column' }))
}

/** The statement around `offset`: its significant tokens (no whitespace or comments), with each parenthesis's match and parent. */
class Statement {
  readonly document: GoogleSqlDocumentScan
  readonly toks: Tok[]
  /** Start character offset of this statement within `text` (0 or right after the preceding top-level `;`). */
  readonly startOffset: number
  /** For a '(' its ')' (or toks.length when unclosed); -1 for any other token. */
  readonly match: number[]
  /** The innermost '(' around each token, or -1. */
  readonly parent: number[]
  /** The token the caret is inside (a string, comment or quoted identifier), if any. */
  readonly inside?: Tok
  /** Each block's top-level token indexes (the statement's under -1), without a parenthesis's closing ')'. */
  private readonly children = new Map<number, number[]>()

  constructor(readonly text: string, readonly offset: number, preScanned?: GoogleSqlDocumentScan) {
    const doc = preScanned && preScanned.text === text
      ? preScanned
      : lastDocumentScan && lastDocumentScan.text === text
        ? lastDocumentScan
        : scanGoogleSqlDocument(text)
    this.document = doc
    const scanned = doc.tokens
    const semiPos = lastSemicolonBefore(scanned, doc.semicolons, offset)
    const firstToken = semiPos >= 0 ? doc.semicolons[semiPos] + 1 : 0
    const start = semiPos >= 0 ? scanned[doc.semicolons[semiPos]].end : 0
    let lastToken = scanned.length, end = text.length
    const nextSemiPos = semiPos + 1
    if (nextSemiPos < doc.semicolons.length) {
      const nextSemiIdx = doc.semicolons[nextSemiPos]
      if (scanned[nextSemiIdx].start >= offset) {
        lastToken = nextSemiIdx
        end = scanned[nextSemiIdx].start
      }
    }
    this.startOffset = start
    const toks: Tok[] = []
    for (let i = firstToken; i < lastToken; i++) {
      const token = scanned[i]
      if (!this.inside && (token.kind === 'comment' || token.kind === 'string' || token.kind === 'quotedIdentifier')
        && token.start < offset && (offset < token.end || (offset === token.end && !!token.open))) {
        const slice = text.slice(token.start, token.end)
        this.inside = { ...token, text: slice, upper: '' }
      }
      if (token.kind === 'whitespace' || token.kind === 'comment') continue
      // `my-proj.123`, `my-proj.2024_sales`: the scanner reads `.123` / `.2024` as a number starting with `.`; split off `.` when adjacent to a name/segment.
      if (token.kind === 'number' && text.charCodeAt(token.start) === 46 && token.end - token.start >= 2) {
        const prev = scanned[i - 1]
        const dotAfterName = !!prev && prev.end === token.start
          && (prev.kind === 'word' || prev.kind === 'quotedIdentifier' || (prev.kind === 'number' && toks.length >= 2 && (isPunct(toks.at(-2), '.') || isPunct(toks.at(-2), '-'))))
        if (dotAfterName) {
          toks.push({ kind: 'punctuation', start: token.start, end: token.start + 1, text: '.', upper: '' })
          toks.push({ kind: 'number', start: token.start + 1, end: token.end, text: text.slice(token.start + 1, token.end), upper: '' })
          continue
        }
      }
      // `my-proj-2.sales`: the scanner reads `2.` as a number; a name follows, so it is `2` then a dot.
      // So is a dashed name's last piece before a dot (my-project-123456.), whatever follows.
      if (token.kind === 'number' && text.charCodeAt(token.end - 1) === 46 && token.end - token.start >= 2) {
        let digitsOnly = true
        for (let c = token.start; c < token.end - 1; c++) {
          const code = text.charCodeAt(c)
          if (code < 48 || code > 57) { digitsOnly = false; break }
        }
        const prev = scanned[i - 1], next = scanned[i + 1]
        const dashedPiece = prev?.kind === 'punctuation' && text.charCodeAt(prev.start) === 45 && prev.end === token.start
        if (digitsOnly && ((next?.kind === 'word' && next.start === token.end) || dashedPiece)) {
          toks.push({ kind: 'number', start: token.start, end: token.end - 1, text: text.slice(token.start, token.end - 1), upper: '' })
          toks.push({ kind: 'punctuation', start: token.end - 1, end: token.end, text: '.', upper: '' })
          continue
        }
      }
      // `my-project-123456.2024_sales`, `my-project-123456.2024e1`, `my-proj.123-456.789`: the scanner reads `123456.2024e1` as one number;
      // split at `.` when adjacent to `-` (after a piece) or `.` and the right side has no exponent sign (`[+-]`).
      if (token.kind === 'number') {
        const prev = scanned[i - 1]
        const afterDash = prev?.kind === 'punctuation' && text.charCodeAt(prev.start) === 45 && prev.end === token.start
          && toks.length >= 2 && isPiece(toks.at(-2)) && toks.at(-2)!.end === prev.start
        const afterDot = prev?.kind === 'punctuation' && text.charCodeAt(prev.start) === 46 && prev.end === token.start
        if (afterDash || afterDot) {
          const slice = text.slice(token.start, token.end)
          const match = /^([0-9]+)\.([0-9]+(?:[eE][0-9]+)?|[eE][0-9]+)$/.exec(slice)
          if (match) {
            const dot = token.start + match[1].length
            toks.push({ kind: 'number', start: token.start, end: dot, text: match[1], upper: '' })
            toks.push({ kind: 'punctuation', start: dot, end: dot + 1, text: '.', upper: '' })
            const rightText = match[2]
            const rightFirst = rightText.charCodeAt(0)
            if (rightFirst === 69 || rightFirst === 101) {
              const next = scanned[i + 1]
              if (next?.kind === 'word' && next.start === token.end && next.end <= end) {
                const merged = rightText + text.slice(next.start, next.end)
                toks.push({ kind: 'word', start: dot + 1, end: next.end, text: merged, upper: merged.toUpperCase() })
                i++
              } else {
                toks.push({ kind: 'word', start: dot + 1, end: token.end, text: rightText, upper: rightText.toUpperCase() })
              }
            } else {
              toks.push({ kind: 'number', start: dot + 1, end: token.end, text: rightText, upper: '' })
            }
            continue
          }
        }
      }
      const slice = text.slice(token.start, token.end)
      toks.push({ ...token, text: slice, upper: token.kind === 'word' ? slice.toUpperCase() : '' })
    }
    this.toks = toks
    this.match = this.toks.map(() => -1)
    this.parent = this.toks.map(() => -1)
    const stack: number[] = []
    this.toks.forEach((token, index) => {
      const parent = stack.at(-1) ?? -1
      this.parent[index] = parent
      const closing = isPunct(token, ')') && stack.length > 0
      if (!closing) { const list = this.children.get(parent); if (list) list.push(index); else this.children.set(parent, [index]) }
      if (isPunct(token, '(')) { stack.push(index); this.match[index] = this.toks.length }
      else if (closing) this.match[stack.pop()!] = index
    })
  }

  /** The innermost '(' around a text position, or -1. */
  parentAt(offset: number): number {
    let found = -1
    const { toks, match } = this
    for (let index = 0; index < toks.length; index++) {
      const token = toks[index]
      if (token.start >= offset) break
      if (isPunct(token, '(') && token.end <= offset && (match[index] >= toks.length || toks[match[index]].start >= offset)) found = index
    }
    return found
  }

  /** A block's top-level token indexes: the statement's (open -1) or a parenthesis's. */
  top(open: number): readonly number[] {
    return this.children.get(open) ?? []
  }

  /** A query starts with SELECT, WITH or a FROM-first pipeline. The statement is always a block. */
  isQuery(open: number): boolean {
    const first = this.toks[open + 1]
    // While entering the date part, EXTRACT( FROM x) starts with its argument separator.
    return open < 0 || isWord(first, 'SELECT', 'WITH')
      || (isWord(first, 'FROM') && !isWord(this.toks[open - 1], 'EXTRACT'))
  }

  /** The parentheses around `index`, innermost first. */
  ancestors(open: number): number[] {
    const out: number[] = []
    for (let at = open; at >= 0; at = this.parent[at]) out.push(at)
    return out
  }
}

/** A run of tokens with the index of each in the statement. */
type Run = readonly number[]

/** The segments of a block split at its top-level set operations (an EXCEPT after `*` belongs to the select list). */
function segments(statement: Statement, open: number): Run[] {
  const { toks } = statement, out: number[][] = [[]]
  for (const index of statement.top(open)) {
    const token = toks[index], before = toks[index - 1]
    if (token.kind === 'word' && setWords.has(token.upper) && !(token.upper === 'EXCEPT' && isPunct(before, '*'))) { out.push([]); continue }
    out.at(-1)!.push(index)
  }
  return out
}

/** Reads one block: its WITH queries, and per segment its sources and select list's shape. */
class BlockReader {
  private readonly bodies = new Map<number, { readonly outer: ReadonlyMap<string, CteScope>; readonly runs: Run[]; readonly env: ReadonlyMap<string, CteScope> }>()
  private readonly shapes = new Map<number, { readonly outer: ReadonlyMap<string, CteScope>; readonly shape: QueryShape }>()
  private depth = 0
  /** For each WITH query's body '(', the lexical CTE environment visible inside that body (outer CTEs + earlier siblings, plus itself if RECURSIVE). */
  readonly cteParenEnv = new Map<number, ReadonlyMap<string, CteScope>>()

  constructor(private readonly statement: Statement) {}

  private get toks() { return this.statement.toks }

  /** The block's segments after its WITH queries, plus the CTE environment visible in the block's body after its WITH clause. */
  body(open: number, outer: ReadonlyMap<string, CteScope>): { readonly runs: Run[]; readonly env: ReadonlyMap<string, CteScope> } {
    const kept = this.bodies.get(open)
    if (kept && kept.outer === outer) return kept
    const read = this.readBody(open, outer)
    this.bodies.set(open, { outer, ...read })
    return read
  }

  private readBody(open: number, outer: ReadonlyMap<string, CteScope>): { readonly runs: Run[]; readonly env: ReadonlyMap<string, CteScope> } {
    const all = segments(this.statement, open)
    const first = all[0]
    if (!first.length || !isWord(this.toks[first[0]], 'WITH')) return { runs: all, env: outer }
    let at = 1
    const recursive = isWord(this.toks[first[at]], 'RECURSIVE')
    if (recursive) at++
    const env = new Map(outer)
    while (at < first.length) {
      const name = this.toks[first[at]], as = this.toks[first[at + 1]], paren = first[at + 2]
      if (!isName(name) || !isWord(as, 'AS') || !isPunct(this.toks[paren], '(')) break
      const cteName = partsOf(name).join('.')
      const before = new Map(env)
      // Read before its name is added: a WITH query sees only outer CTEs and the siblings before it (without RECURSIVE).
      const cte: CteScope = { name: cteName, shape: this.shape(paren, before) }
      env.set(cteName.toLowerCase(), cte)
      // Inside this CTE's body, RECURSIVE exposes the CTE itself (but never later siblings).
      this.cteParenEnv.set(paren, recursive ? new Map(env) : before)
      at += 3
      if (!isPunct(this.toks[first[at]], ',')) break
      at++
    }
    return { runs: [first.slice(at), ...all.slice(1)], env }
  }

  /** The columns a parenthesized query gives: its first segment's select list. Nesting past readerLimits.depth gives none. */
  shape(open: number, outer: ReadonlyMap<string, CteScope>): QueryShape {
    const kept = this.shapes.get(open)
    if (kept && kept.outer === outer) return kept.shape
    if (this.depth >= readerLimits.depth) return { columns: [], stars: [] }
    this.depth++
    try {
      const { runs: [first], env } = this.body(open, outer)
      const outputs = this.visibleSources(first, env)
      const shape = outputs.length === 1 && outputs[0].kind === 'derived'
        ? outputs[0].shape : { columns: [], stars: outputs }
      this.shapes.set(open, { outer, shape })
      return shape
    } finally { this.depth-- }
  }

  /** End a pipe operator at the next separator, or at the end of a nested query. While editing
   * a projection, offer its inputs. Resolve inherited fields lazily, like a SELECT star. */
  visibleSources(run: Run, env: ReadonlyMap<string, CteScope>, caret?: number): ScopeSource[] {
    const { toks } = this
    let sources: ScopeSource[] = []
    let start = 0
    for (let at = 0; at <= run.length; at++) {
      const boundary = at === run.length || pipeAt(toks, run[at])
      if (!boundary) continue
      const complete = caret === undefined || (at < run.length && toks[run[at] + 1].end <= caret)
      const stage = !start && at === run.length ? run : run.slice(start, at)
      const op = toks[stage[0]]
      if (!start) {
        sources = this.sources(stage, env, caret).map(source => resolveCte(source, name => env.get(name)))
        if (complete && stage.some(index => isWord(toks[index], 'SELECT'))) {
          sources = [{ kind: 'derived', shape: this.selectShape(stage, sources) }]
        }
      } else if (isWord(op, 'JOIN', 'LEFT', 'RIGHT', 'FULL') || isWord(op, 'INNER', 'CROSS')) {
        const join = stage.findIndex(index => isWord(toks[index], 'JOIN'))
        const source = join >= 0 ? this.item(stage, join + 1, env).source : undefined
        if (source) sources.push(resolveCte(source, name => env.get(name)))
      } else if (complete && isWord(op, 'SELECT')) {
        sources = [{ kind: 'derived', shape: this.selectShape(stage, sources) }]
      } else if (complete && isWord(op, 'CALL')) {
        // A table function can replace the entire row. The index exposes its signature only.
        // The argument list is one item in this run, so a following range alias is still known.
        const args = stage.findIndex(index => isPunct(toks[index], '('))
        const alias = args > 0 ? this.aliasAt(stage, args + 1).alias : undefined
        sources = alias ? [{ kind: 'derived', name: alias, shape: { columns: [], stars: [] } }] : []
      } else if (complete && isWord(op, 'AGGREGATE')) {
        const group = stage.findIndex(index => isWord(toks[index], 'GROUP'))
        const by = isWord(toks[stage[group + 1]], 'AND') && isWord(toks[stage[group + 2]], 'ORDER') ? group + 3 : group + 1
        const columns = [...this.selectShape(stage, [], 1, true).columns]
        if (group >= 0 && isWord(toks[stage[by]], 'BY')) {
          for (const column of this.selectShape(stage, [], by + 1, true).columns) columns.push(column)
        }
        sources = [{ kind: 'derived', shape: { columns, stars: [] } }]
      } else if (complete && isWord(op, 'EXTEND')) {
        sources.push({ kind: 'derived', shape: this.selectShape(stage, [], 1) })
      } else if (complete && isWord(op, 'AS') && isName(toks[stage[1]])) {
        const name = partsOf(toks[stage[1]]).join('.')
        sources = sources.length === 1 && sources[0].kind !== 'derived'
          ? [{ ...sources[0], name }] : [{ kind: 'derived', name, shape: { columns: [], stars: sources } }]
      } else if (complete && isWord(op, 'DROP', 'RENAME')) {
        const starNames = new Map<string, string | null>()
        for (let i = 1; i < stage.length; i++) {
          const column = toks[stage[i]]
          if (!isName(column)) continue
          const key = partsOf(column).join('.').toLowerCase()
          if (isWord(op, 'DROP')) starNames.set(key, null)
          else {
            const next = isWord(toks[stage[i + 1]], 'AS') ? i + 2 : i + 1
            if (isName(toks[stage[next]])) {
              starNames.set(key, partsOf(toks[stage[next]]).join('.'))
              i = next
            }
          }
        }
        // Preserve source qualifiers within the reader's limit. Group very wide inputs to keep
        // an alternating sequence of EXTEND and DROP from building a quadratic source graph.
        const columns = sources.length === 1 && isWord(op, 'RENAME')
          ? [...starNames.values()].filter((value): value is string => value !== null) : []
        sources = sources.length > readerLimits.depth
          ? [{ kind: 'derived', shape: { columns: [], stars: sources, starNames } }]
          : sources.map(source => ({
            kind: 'derived', name: source.name, shape: { columns, stars: [source], starNames },
            qualified: source.kind === 'derived' ? source.qualified ?? source : source
          }))
      }
      if (!complete) break
      start = at + 2
    }
    return sources
  }

  /** A segment's sources: the targets of DML, then its FROM (or MERGE's USING) items. An INSERT's target counts only for a caret
   *  in its column list (`caret`; its SELECT reads other tables), unless `includeInsertTarget` is true. */
  sources(run: Run, env: ReadonlyMap<string, CteScope>, caret?: number, includeInsertTarget = false): ScopeSource[] {
    const { toks } = this
    const out: ScopeSource[] = []
    const lead = toks[run[0]]
    if (isWord(lead, 'UPDATE', 'DELETE', 'MERGE', 'INSERT')) {
      let at = 1
      if (isWord(toks[run[at]], 'FROM', 'INTO')) at++
      const target = this.item(run, at, env, true)
      const list = run[target.next] ?? -1
      const inList = isPunct(toks[list], '(') && caret !== undefined && toks[list].end <= caret
        && (this.statement.match[list] >= toks.length || toks[this.statement.match[list]].start >= caret)
      if (target.source && (!isWord(lead, 'INSERT') || inList || includeInsertTarget)) out.push(target.source)
    }
    for (let at = 0; at < run.length; at++) {
      const token = toks[run[at]]
      const using = isWord(token, 'USING') && isWord(lead, 'MERGE')
      if (!isWord(token, 'FROM') && !using) continue
      if (isWord(lead, 'DELETE') && at <= 1) continue
      const items: ScopeSource[] = []
      // The items' names so far, lowercased: implicit unnest asks of each new item whether it starts with one.
      const names = new Set<string>()
      let next = at + 1
      while (next < run.length) {
        const word = toks[run[next]]
        if (word.kind === 'word' && (fromEnd.has(word.upper) || word.upper === 'FROM')) break
        if (isPunct(word, ',') || (word.kind === 'word' && joinWords.has(word.upper))) { next++; continue }
        const read = this.item(run, next, env)
        if (read.source) {
          const source = implicitUnnest(read.source, names)
          items.push(source)
          if (source.name) names.add(source.name.toLowerCase())
        }
        next = this.skipCondition(run, Math.max(read.next, next + 1))
        if (using) break
      }
      for (const source of items) out.push(source)
      // The scan goes on from where the items ended, so text with many FROMs is read once.
      at = next - 1
    }
    return out
  }

  /** Skips a join's ON or USING condition (and anything else it does not read) to the next item. */
  private skipCondition(run: Run, at: number): number {
    const { toks } = this
    let inPipe = false
    while (at < run.length) {
      const token = toks[run[at]]
      // A comma in an EXTEND list does not introduce another FROM source.
      if (pipeAt(toks, run[at])) inPipe = true
      if ((!inPipe && isPunct(token, ',')) || (token.kind === 'word' && (joinWords.has(token.upper) || fromEnd.has(token.upper) || token.upper === 'FROM'))) return at
      at++
    }
    return at
  }

  /** One FROM item at `at`: a table name, a subquery or UNNEST, with its alias. A DML `target` may be followed by a column list. */
  item(run: Run, at: number, env: ReadonlyMap<string, CteScope>, target = false): { source?: ScopeSource; next: number } {
    const { toks } = this
    const token = toks[run[at]]
    let source: ScopeSource | undefined
    if (isPunct(token, '(')) {
      source = this.statement.isQuery(run[at]) ? { kind: 'derived', shape: this.shape(run[at], env) } : undefined
      at++
    } else if (isWord(token, 'UNNEST') && isPunct(toks[run[at + 1]], '(')) {
      const inner = this.statement.top(run[at + 1]).map(index => toks[index])
      const path = chainOf(inner)
      source = path ? { kind: 'unnest', path } : undefined
      at += 2
    } else if (isName(token)) {
      const first = dashed(toks, run, at)
      const parts = [...first.parts]
      at = first.next
      while (isPunct(toks[run[at]], '.') && (isPiece(toks[run[at + 1]]) || toks[run[at + 1]]?.kind === 'quotedIdentifier')) {
        const nextSeg = dashed(toks, run, at + 1)
        for (const part of nextSeg.parts) parts.push(part)
        at = nextSeg.next
      }
      // Wildcard table suffix written without backticks (`FROM analytics.events_* e`): join adjacent `*` onto the table name.
      if (isPunct(toks[run[at]], '*') && toks[run[at]].start === toks[run[at - 1]].end && parts.length > 0 && !parts.at(-1)!.endsWith('*')) {
        parts[parts.length - 1] += '*'
        at++
      }
      // A table-valued function's columns are not indexed.
      if (isPunct(toks[run[at]], '(') && !target) return { next: at + 1 }
      source = { kind: 'object', name: parts.at(-1)!, parts, span: { start: token.start, end: toks[run[at - 1]].end } }
    } else return { next: at + 1 }
    const { alias, next } = this.aliasAt(run, this.skipModifiers(run, at))
    if (source && alias !== undefined) source = { ...source, name: alias }
    return { source, next: this.skipModifiers(run, next) }
  }

  private aliasAt(run: Run, at: number): { alias?: string; next: number } {
    const token = this.toks[run[at]]
    if (isWord(token, 'AS') && isAlias(this.toks[run[at + 1]])) {
      return { alias: partsOf(this.toks[run[at + 1]]).join('.'), next: at + 2 }
    }
    if (isAlias(token) && !(token.kind === 'word' && notAliases.has(token.upper))) {
      return { alias: partsOf(token).join('.'), next: at + 1 }
    }
    return { next: at }
  }

  /** Skips FOR SYSTEM_TIME AS OF <expression> (whose AS names nothing) and TABLESAMPLE <method> (…), before or after an alias. */
  private skipModifiers(run: Run, at: number): number {
    const { toks } = this
    for (;;) {
      if (isWord(toks[run[at]], 'FOR') && isWord(toks[run[at + 1]], 'SYSTEM_TIME')) {
        at += 2
        if (isWord(toks[run[at]], 'AS') && isWord(toks[run[at + 1]], 'OF')) at += 2
        at = this.skipTimestampExpr(run, at)
      } else if (isWord(toks[run[at]], 'TABLESAMPLE')) {
        at++
        if (toks[run[at]]?.kind === 'word') at++
        if (isPunct(toks[run[at]], '(')) at++
      } else return at
    }
  }

  /** Consumes one `FOR SYSTEM_TIME AS OF` timestamp expression without swallowing a trailing un-`AS`'d table alias or clause keyword. */
  private skipTimestampExpr(run: Run, at: number): number {
    const { toks } = this
    const isExprName = (token: Tok | undefined): token is Tok => isName(token) && !(token.kind === 'word' && timestampStopWords.has(token.upper))
    while (at < run.length) {
      while (at < run.length && isPunct(toks[run[at]], '+', '-')) at++
      const token = toks[run[at]]
      if (!token) break
      if (isWord(token, 'INTERVAL')) {
        at++
        while (at < run.length && isPunct(toks[run[at]], '+', '-')) at++
        const operand = toks[run[at]]
        if (!operand) break
        if (isPunct(operand, '(') || operand.kind === 'number' || operand.kind === 'string' || operand.kind === 'parameter' || isExprName(operand)) at++
        else break
        if (toks[run[at]]?.kind === 'word' && intervalUnits.has(toks[run[at]].upper)) at++
        if (isWord(toks[run[at]], 'TO') && toks[run[at + 1]]?.kind === 'word' && intervalUnits.has(toks[run[at + 1]].upper)) at += 2
      } else if (isWord(token, 'CASE')) {
        let depth = 1
        at++
        while (at < run.length && depth > 0) {
          const cur = toks[run[at]]
          if (cur?.kind === 'word' && cur.upper !== 'WHEN' && timestampStopWords.has(cur.upper)) break
          if (isWord(cur, 'CASE')) depth++
          else if (isWord(cur, 'END')) depth--
          at++
        }
      } else if (isWord(token, 'TIMESTAMP', 'DATE', 'DATETIME', 'TIME') && toks[run[at + 1]]?.kind === 'string') {
        at += 2
      } else if (isPunct(token, '(') || token.kind === 'string' || token.kind === 'number' || token.kind === 'parameter' || token.kind === 'systemVariable') {
        at++
      } else if (isExprName(token)) {
        at++
        while (isPunct(toks[run[at]], '.') && isName(toks[run[at + 1]])) at += 2
        if (isPunct(toks[run[at]], '(')) at++
      } else break
      if (at < run.length && isPunct(toks[run[at]], '+', '-', '*', '/')) { at++; continue }
      break
    }
    return at
  }

  /** A segment's select list: named columns (aliases, a column reference's last part) and `*` or `alias.*`. */
  selectShape(run: Run, sources: readonly ScopeSource[], start?: number, aggregate = false): QueryShape {
    const { toks } = this
    let at = start ?? run.findIndex(index => isWord(toks[index], 'SELECT')) + 1
    if (at === 0) return { columns: [], stars: [] }
    if (isWord(toks[run[at]], 'AS') && isWord(toks[run[at + 1]], 'STRUCT', 'VALUE')) at += 2
    if (isWord(toks[run[at]], 'DISTINCT', 'ALL')) at++
    const columns: string[] = [], stars: ScopeSource[] = []
    // Each source is a star's once, however many times `*` names it (SELECT *, *, t.*).
    const starred = new Set<ScopeSource>()
    const star = (source: ScopeSource, starNames?: ReadonlyMap<string, null>) => {
      if (starred.has(source)) return
      starred.add(source)
      stars.push(starNames ? { kind: 'derived', shape: { columns: [], stars: [source], starNames } } : source)
    }
    let everyStarred = false
    // The sources by name (the first of each), built the first time an `alias.*` asks.
    let names: Map<string, ScopeSource> | undefined
    const byName = () => {
      if (!names) {
        names = new Map()
        for (const source of sources) if (source.name && !names.has(source.name.toLowerCase())) names.set(source.name.toLowerCase(), source)
      }
      return names
    }
    let item: Tok[] = []
    const finish = () => {
      if (!item.length) return
      if (aggregate) {
        if (isWord(item.at(-2), 'NULLS') && isWord(item.at(-1), 'FIRST', 'LAST')) item.length -= 2
        if (isWord(item.at(-1), 'ASC', 'DESC')) item.pop()
        if (!item.length) return
      }
      const last = item.at(-1)!, before = item.at(-2)
      const starAt = item.findIndex(token => isPunct(token, '*'))
      let except: Map<string, null> | undefined
      if (starAt >= 0 && isWord(item[starAt + 1], 'EXCEPT') && isPunct(item[starAt + 2], '(')) {
        except = new Map()
        for (const index of this.statement.top(run[at - item.length + starAt + 2])) {
          const excluded = toks[index]
          if (isName(excluded)) except.set(partsOf(excluded).join('.').toLowerCase(), null)
        }
      }
      if (starAt === 0) {
        if (!everyStarred) for (const source of sources) star(source, except)
        everyStarred = true
      }
      else if (starAt > 1 && isPunct(item[starAt - 1], '.')) {
        const chain = chainOf(item.slice(0, starAt - 1))
        const named = chain?.length === 1 ? byName().get(chain[0].toLowerCase()) : undefined
        if (named) star(named.kind === 'derived' ? named.qualified ?? named : named, except)
      } else if (isWord(before, 'AS') && isName(last)) columns.push(partsOf(last).join('.'))
      else {
        const chain = chainOf(item)
        if (chain) columns.push(chain.at(-1)!)
        else if (isAlias(last) && before && (valueEnds.has(before.kind) || isPunct(before, '('))) columns.push(partsOf(last).join('.'))
      }
      item = []
    }
    for (; at < run.length; at++) {
      const token = toks[run[at]]
      if (token.kind === 'word' && selectEnd.has(token.upper)) break
      if (isPunct(token, ',')) { finish(); continue }
      item.push(token)
    }
    finish()
    return { columns, stars }
  }
}

/** `FROM orders o, o.items AS item`: a path that starts with an earlier item's name is that item's array, not a table. */
function implicitUnnest(source: ScopeSource, earlier: ReadonlySet<string>): ScopeSource {
  if (source.kind !== 'object' || source.parts.length < 2) return source
  return earlier.has(source.parts[0].toLowerCase()) ? { kind: 'unnest', name: source.name, path: source.parts } : source
}

/** Whether a token can be a piece of a dashed or digit-starting name (a word or a number). */
const isPiece = (token: Tok | undefined): token is Tok => !!token && (token.kind === 'word' || token.kind === 'number')

/** The first and last pieces of an unquoted segment (`my-proj-2`, `2024_sales`, `2024_sales-v2`, no spaces) around piece `index`. */
function segmentSpan(toks: readonly Tok[], index: number): [number, number] {
  let lo = index, hi = index
  for (;;) {
    if (isPunct(toks[lo - 1], '-') && toks[lo - 1].end === toks[lo].start && isPiece(toks[lo - 2]) && toks[lo - 2].end === toks[lo - 1].start) lo -= 2
    else if (toks[lo].kind === 'word' && toks[lo - 1]?.kind === 'number' && toks[lo - 1].end === toks[lo].start) lo--
    else break
  }
  for (;;) {
    if (isPunct(toks[hi + 1], '-') && toks[hi + 1].start === toks[hi].end && isPiece(toks[hi + 2]) && toks[hi + 2].start === toks[hi + 1].end) hi += 2
    else if (toks[hi].kind === 'number' && toks[hi + 1]?.kind === 'word' && toks[hi + 1].start === toks[hi].end) hi++
    else break
  }
  return [lo, hi]
}

/** A name at run position `at` with any dashed or digit-starting pieces (`my-proj-2`, `2024_sales`) joined on. */
function dashed(toks: readonly Tok[], run: Run, at: number): { parts: string[]; next: number } {
  const token = toks[run[at]]
  if (!isPiece(token)) return { parts: partsOf(token), next: at + 1 }
  let text = token.text, end = token.end
  at++
  for (;;) {
    const next = toks[run[at]]
    if (next?.kind === 'word' && next.start === end && toks[run[at - 1]]?.kind === 'number') {
      text += next.text
      end = next.end
      at++
    } else if (isPunct(next, '-') && next.start === end && isPiece(toks[run[at + 1]]) && toks[run[at + 1]].start === next.end) {
      text += '-' + toks[run[at + 1]].text
      end = toks[run[at + 1]].end
      at += 2
    } else break
  }
  return { parts: [text], next: at }
}

/** A run that is only a name chain (`a.b.c`, `` `p.d`.t ``) as its parts, else undefined. */
function chainOf(tokens: readonly Tok[]): string[] | undefined {
  if (!tokens.length || tokens.length % 2 === 0) return
  const parts: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (index % 2 === 0 ? !isName(token) : !isPunct(token, '.')) return
    if (index % 2 === 0) for (const part of partsOf(token)) parts.push(part)
  }
  return parts
}

/** The scope a position sees: the sources of its query block's segment, then of each enclosing query block's segment that holds
 *  it (a WITH query's body sees no other query's sources), and the WITH queries visible in its lexical scope (inner shadowing outer). */
function scopeAt(statement: Statement, open: number, offset: number): QueryScope {
  const reader = new BlockReader(statement)
  const blocks = statement.ancestors(open).filter(block => statement.isQuery(block))
  if (!blocks.includes(-1)) blocks.push(-1)
  const bodies = new Map<number, { readonly runs: Run[]; readonly env: ReadonlyMap<string, CteScope> }>()
  // Outer blocks first, passing each block's lexical CTE environment inward (with CTE bodies receiving only earlier siblings).
  let currentEnv: ReadonlyMap<string, CteScope> = new Map()
  for (const block of [...blocks].reverse()) {
    const entryEnv = reader.cteParenEnv.get(block) ?? currentEnv
    const read = reader.body(block, entryEnv)
    bodies.set(block, read)
    currentEnv = read.env
  }
  const visible = [...currentEnv.values()]
  const sources: ScopeSource[] = []
  const end = (run: Run) => run.length ? statement.toks[run.at(-1)!].end : -1
  blocks.forEach((block, depth) => {
    const { runs: body, env } = bodies.get(block)!
    const run = depth === 0 ? body.find(segment => segment.length && end(segment) >= offset) ?? body.at(-1) : body.find(segment => segment.includes(blocks[depth - 1]))
    if (run) for (const source of reader.visibleSources(run, env, offset)) sources.push(source)
  })
  return { sources, ctes: visible }
}

/** A one-part name that is a WITH query refers to it (`find` takes a lower-case name), binding its resolved shape. */
function resolveCte(source: ScopeSource, find: (name: string) => CteScope | undefined): ScopeSource {
  if (source.kind !== 'object' || source.parts.length !== 1) return source
  const cte = find(source.parts[0].toLowerCase())
  return cte ? { kind: 'cte', name: source.name, cte: cte.name, shape: cte.shape, span: source.span } : source
}

/** The top-level token index at `open`'s level immediately before `index`, or -1. */
function prevAtLevel(statement: Statement, index: number, open: number): number {
  let at = index - 1
  while (at > open && statement.parent[at] !== open) at--
  return at > open ? at : -1
}

/** Whether `index` is a closing `)` or an opening `(` whose matching `)` closes before `first`. */
function isClosedGroup(statement: Statement, index: number, first: number): boolean {
  if (index < 0) return false
  const token = statement.toks[index]
  return isPunct(token, ')') || (isPunct(token, '(') && statement.match[index] < first)
}

/** If `index` sits inside/at the end of a `FOR SYSTEM_TIME AS OF <expr>` modifier of the current FROM item, returns the `FOR` token index, else -1. */
function systemTimeBefore(statement: Statement, index: number, open: number): number {
  const { toks } = statement
  const path: number[] = []
  let caseDepth = 0
  for (let at = index; at > open; at--) {
    if (statement.parent[at] !== open) continue
    const token = toks[at]
    if (token.kind === 'word' && token.upper === 'END') { caseDepth++; path.push(at); continue }
    if (caseDepth > 0) {
      if (token.kind === 'word' && token.upper === 'CASE') caseDepth--
      else if (token.kind === 'word' && (token.upper === 'FROM' || token.upper === 'JOIN' || token.upper === 'ON' || token.upper === 'USING' || (fromEnd.has(token.upper) && token.upper !== 'WHEN'))) break
      path.push(at)
      continue
    }
    if (isPunct(token, ',')) break
    if (token.kind === 'word' && (token.upper === 'FROM' || token.upper === 'JOIN' || token.upper === 'ON' || token.upper === 'USING' || fromEnd.has(token.upper))) break
    path.push(at)
  }
  // `path` is reversed (from `index` back toward the item start); require at least one token after `OF`.
  for (let i = path.length - 1; i >= 4; i--) {
    if (isWord(toks[path[i]], 'FOR') && isWord(toks[path[i - 1]], 'SYSTEM_TIME') && isWord(toks[path[i - 2]], 'AS') && isWord(toks[path[i - 3]], 'OF')) {
      return path[i]
    }
  }
  return -1
}

/** Whether `index` is the date-part unit word of an `INTERVAL <expr> <unit>` phrase at `open`'s level. */
function isIntervalUnit(statement: Statement, index: number, open: number): boolean {
  const { toks } = statement
  if (toks[index]?.kind !== 'word' || !intervalUnits.has(toks[index].upper)) return false
  let at = prevAtLevel(statement, index, open)
  if (at >= 0 && isWord(toks[at], 'TO')) {
    const firstUnit = prevAtLevel(statement, at, open)
    if (firstUnit < 0 || toks[firstUnit].kind !== 'word' || !intervalUnits.has(toks[firstUnit].upper)) return false
    at = prevAtLevel(statement, firstUnit, open)
  }
  if (at < 0) return false
  const operand = toks[at]
  if (!valueEnds.has(operand.kind) && !isPunct(operand, ')', '(')) return false
  let before = prevAtLevel(statement, at, open)
  while (before >= 0 && isPunct(toks[before], '+', '-')) before = prevAtLevel(statement, before, open)
  return before >= 0 && isWord(toks[before], 'INTERVAL')
}

/** Whether `before` is immediately inside the `FOR [SYSTEM_TIME [AS [OF [TIMESTAMP]]]]` header (expecting an expression, not an alias/next clause). */
function inSystemTimeHeader(statement: Statement, before: number, open: number): boolean {
  const { toks } = statement
  const p1 = prevAtLevel(statement, before, open)
  const p2 = p1 >= 0 ? prevAtLevel(statement, p1, open) : -1
  const p3 = p2 >= 0 ? prevAtLevel(statement, p2, open) : -1
  const p4 = p3 >= 0 ? prevAtLevel(statement, p3, open) : -1
  const tok0 = toks[before]
  if (isWord(tok0, 'FOR')) return true
  if (isWord(tok0, 'SYSTEM_TIME') && p1 >= 0 && isWord(toks[p1], 'FOR')) return true
  if (isWord(tok0, 'AS') && p1 >= 0 && isWord(toks[p1], 'SYSTEM_TIME') && p2 >= 0 && isWord(toks[p2], 'FOR')) return true
  if (isWord(tok0, 'OF') && p1 >= 0 && isWord(toks[p1], 'AS') && p2 >= 0 && isWord(toks[p2], 'SYSTEM_TIME') && p3 >= 0 && isWord(toks[p3], 'FOR')) return true
  if (isWord(tok0, 'TIMESTAMP') && p1 >= 0 && isWord(toks[p1], 'OF') && p2 >= 0 && isWord(toks[p2], 'AS') && p3 >= 0 && isWord(toks[p3], 'SYSTEM_TIME') && p4 >= 0 && isWord(toks[p4], 'FOR')) return true
  if (isWord(tok0, 'CASE') && systemTimeBefore(statement, before, open) >= 0) return true
  if (isWord(tok0, 'INTERVAL') && systemTimeBefore(statement, before, open) >= 0) return true
  if (isWord(tok0, 'TO') && p1 >= 0 && isIntervalUnit(statement, p1, open) && !(p2 >= 0 && isWord(toks[p2], 'TO')) && systemTimeBefore(statement, before, open) >= 0) return true
  let op = p1
  while (op >= 0 && isPunct(toks[op], '+', '-')) op = prevAtLevel(statement, op, open)
  if (op >= 0 && isWord(toks[op], 'INTERVAL') && systemTimeBefore(statement, before, open) >= 0) return true
  return false
}

/** Whether the FROM item ending at `before` already carries an alias. */
function hasFromAlias(statement: Statement, before: number, open: number, first: number): boolean {
  const { toks } = statement
  const merge = isWord(toks[open + 1] ?? toks[0], 'MERGE')
  let at = before
  for (;;) {
    if (at < 0) return false
    if (isClosedGroup(statement, at, first)) {
      const p1 = prevAtLevel(statement, at, open)
      const p2 = p1 >= 0 ? prevAtLevel(statement, p1, open) : -1
      // Skip trailing TABLESAMPLE <method> (...), PIVOT(...), or UNPIVOT(...) modifiers; closed join USING (...) accepts no alias.
      if (p1 >= 0 && toks[p1].kind === 'word' && p2 >= 0 && isWord(toks[p2], 'TABLESAMPLE')) {
        at = prevAtLevel(statement, p2, open)
        continue
      }
      if (p1 >= 0 && isWord(toks[p1], 'PIVOT', 'UNPIVOT')) {
        at = prevAtLevel(statement, p1, open)
        continue
      }
      if (p1 >= 0 && isWord(toks[p1], 'USING') && !merge) return true
    }
    const st = systemTimeBefore(statement, at, open)
    if (st >= 0) {
      const prev = prevAtLevel(statement, at, open)
      const isExprEnd = !isName(toks[at])
        || isWord(toks[at], 'END')
        || (prev >= 0 && isPunct(toks[prev], '+', '-', '*', '/'))
        || (prev >= 0 && isWord(toks[prev], 'OF') && isWord(toks[prevAtLevel(statement, prev, open)], 'AS'))
        || isIntervalUnit(statement, at, open)
      if (isExprEnd) {
        at = prevAtLevel(statement, st, open)
        continue
      }
    }
    break
  }
  if (at < 0 || !isName(toks[at])) return false
  if (toks[at].kind === 'word' && notAliases.has(toks[at].upper)) return false
  const segStart = isPiece(toks[at]) ? segmentSpan(toks, at)[0] : at
  const prev2 = prevAtLevel(statement, segStart, open)
  const prev2Tok = prev2 >= 0 ? toks[prev2] : undefined
  if (!prev2Tok || isPunct(prev2Tok, '.') || isPunct(prev2Tok, '-') || isPunct(prev2Tok, ',')) return false
  if (isWord(toks[at], 'OFFSET') && isWord(prev2Tok, 'WITH')) return false
  if (prev2Tok.kind === 'word' && (objectWords.has(prev2Tok.upper) || (prev2Tok.upper === 'USING' && merge))) return false
  if (isWord(prev2Tok, 'OF') && isWord(toks[prevAtLevel(statement, prev2, open)], 'AS')) return false
  return true
}

/** Whether `open` opens a table's column list (`CREATE TABLE d.t (`) or a routine's parameters (`CREATE FUNCTION d.f(`). */
function opensDefinition(statement: Statement, open: number): 'table' | 'routine' | undefined {
  const { toks } = statement
  let at = open - 1
  // Only the defined object's dotted name stands between the keyword and `(`: `d.t OPTIONS(` is an option list.
  while (at >= 0 && !isWord(toks[at], 'TABLE', 'FUNCTION', 'PROCEDURE') && (isName(toks[at]) || isPunct(toks[at], '.') || isPunct(toks[at], '-'))) {
    // CREATE TABLE IF NOT EXISTS d.t (
    if (isName(toks[at]) && isWord(toks[at - 1], 'EXISTS') && isWord(toks[at - 2], 'NOT') && isWord(toks[at - 3], 'IF')) { at -= 4; break }
    if (isName(toks[at]) && isName(toks[at - 1]) && !isWord(toks[at - 1], 'TABLE', 'FUNCTION', 'PROCEDURE')) return
    at--
  }
  if (at < 0 || at === open - 1) return
  return isWord(toks[at], 'TABLE') ? 'table' : isWord(toks[at], 'FUNCTION', 'PROCEDURE') ? 'routine' : undefined
}

/**
 * Where a new column's name goes: first in a table's definition or after a comma there (`CREATE TABLE d.t (a INT64, |`), and
 * after `ADD COLUMN` (`ALTER TABLE d.t ADD COLUMN |`, `ADD COLUMN IF NOT EXISTS |`); also a routine's parameter, a renamed name
 * after `RENAME ... TO`, and an option's name at the start of an `OPTIONS(` entry.
 */
function columnNamePlace(statement: Statement, first: number, open: number): 'definition' | 'added' | 'parameter' | 'renamed' | 'option' | undefined {
  const { toks } = statement
  const before = prevAtLevel(statement, first, open)
  if (open >= 0) {
    // An option's name starts each entry of `OPTIONS(`: `OPTIONS(description = 'x', |`.
    if (isWord(toks[open - 1], 'OPTIONS') && (before < 0 || isPunct(toks[before], ','))) return 'option'
    const kind = opensDefinition(statement, open)
    // A procedure's parameter may take its mode first: `CREATE PROCEDURE d.p(OUT x INT64)`.
    const mode = kind === 'routine' && before >= 0 && isWord(toks[before], 'IN', 'OUT', 'INOUT') ? prevAtLevel(statement, before, open) : before
    if (!(mode < 0 || isPunct(toks[mode], ','))) return
    return kind === 'table' && mode === before ? 'definition' : kind === 'routine' ? 'parameter' : undefined
  }
  if (before < 0) return
  if (isWord(toks[before], 'TO')) {
    // RENAME TO |, RENAME COLUMN a TO |
    const at = prevAtLevel(statement, before, open)
    if (isWord(toks[at], 'RENAME')) return 'renamed'
    let column = at >= 0 && isName(toks[at]) ? prevAtLevel(statement, at, open) : -1
    // RENAME COLUMN IF EXISTS a TO |
    if (column >= 0 && isWord(toks[column], 'EXISTS') && isWord(toks[prevAtLevel(statement, column, open)], 'IF')) column = prevAtLevel(statement, prevAtLevel(statement, column, open), open)
    return column >= 0 && isWord(toks[column], 'COLUMN') && isWord(toks[prevAtLevel(statement, column, open)], 'RENAME') ? 'renamed' : undefined
  }
  if (isWord(toks[before], 'COLUMN')) return isWord(toks[prevAtLevel(statement, before, open)], 'ADD') ? 'added' : undefined
  if (!isWord(toks[before], 'EXISTS')) return
  const not = prevAtLevel(statement, before, open), ifWord = not >= 0 ? prevAtLevel(statement, not, open) : -1
  const column = ifWord >= 0 ? prevAtLevel(statement, ifWord, open) : -1
  return isWord(toks[not], 'NOT') && isWord(toks[ifWord], 'IF') && column >= 0 && isWord(toks[column], 'COLUMN') && isWord(toks[prevAtLevel(statement, column, open)], 'ADD') ? 'added' : undefined
}

/**
 * Whether the name at `first` is a data type: after a declared variable (`DECLARE x |`, `DECLARE x, y |`), a column's name in a
 * table's definition (`CREATE TABLE d.t (a INT64, b |`) or after `ADD COLUMN`, a routine's parameter (`CREATE FUNCTION d.f(x |`,
 * `CREATE PROCEDURE d.p(OUT x |`), after RETURNS or `SET DATA TYPE`, and a field's name in `STRUCT<a |`.
 */
function isTypePosition(statement: Statement, first: number, open: number): boolean {
  const { toks } = statement
  const previous = prevAtLevel(statement, first, open)
  if (previous < 0) return false
  if (isWord(toks[previous], 'RETURNS')) {
    // Only after a routine's parameter list: a table named returns (`FROM sales.returns in`) is no header.
    const group = prevAtLevel(statement, previous, open)
    const paren = isPunct(toks[group], '(') ? group : isPunct(toks[group], ')') ? statement.match[group] ?? -1 : -1
    return paren >= 0 && opensDefinition(statement, paren) === 'routine'
  }
  if (isWord(toks[previous], 'TYPE')) {
    const data = prevAtLevel(statement, previous, open)
    return data >= 0 && isWord(toks[data], 'DATA') && isWord(toks[prevAtLevel(statement, data, open)], 'SET')
  }
  // ARRAY<| holds a type; STRUCT<| and TABLE<| a field's name first.
  if (isPunct(toks[previous], '<')) return isWord(toks[prevAtLevel(statement, previous, open)], 'ARRAY')
  const name = previous
  if (!isName(toks[name])) return false
  const before = prevAtLevel(statement, name, open)
  if (before >= 0 && isPunct(toks[before], '<', ',') && inStructFields(statement, before, open)) return true
  if (open < 0) {
    if (columnNamePlace(statement, name, open) === 'added') return true
    let at = before
    while (at >= 0 && !isWord(toks[at], 'DECLARE') && (isPunct(toks[at], ',') || isName(toks[at]))) at = prevAtLevel(statement, at, open)
    return at >= 0 && isWord(toks[at], 'DECLARE') && (before === at || isPunct(toks[before], ','))
  }
  const kind = opensDefinition(statement, open)
  // A procedure's parameter mode comes before the name: `(OUT x` has its name next.
  if (kind === 'routine' && isWord(toks[name], 'IN', 'OUT', 'INOUT') && (before < 0 || isPunct(toks[before], ','))) return false
  if (kind === 'routine' && before >= 0 && isWord(toks[before], 'IN', 'OUT', 'INOUT')) {
    const mode = prevAtLevel(statement, before, open)
    return mode < 0 || isPunct(toks[mode], ',')
  }
  return (before < 0 || isPunct(toks[before], ',')) && kind !== undefined
}

/** Whether `at`, a `<` or a comma, is inside `STRUCT<`'s field list at its level: a field's name follows it. */
function inStructFields(statement: Statement, at: number, open: number): boolean {
  const { toks } = statement
  let depth = 0
  for (let i = at; i >= 0; i = prevAtLevel(statement, i, open)) {
    if (isPunct(toks[i], '>')) depth++
    else if (isPunct(toks[i], '<') && depth-- === 0) {
      const before = prevAtLevel(statement, i, open)
      return before >= 0 && isWord(toks[before], 'STRUCT', 'TABLE')
    } else if (isPunct(toks[i], ';')) return false
  }
  return false
}

const columnOptions = ['NOT NULL', 'DEFAULT', 'OPTIONS', 'COLLATE', 'PRIMARY KEY', 'REFERENCES']
const mergeActions = ['UPDATE SET', 'DELETE', 'INSERT']
/** What an expression may go on with after a window's ORDER BY item, listed after its sort and frame words. */
const windowItemOperators = ['IS', 'NOT', 'AND', 'OR', 'IN', 'BETWEEN', 'LIKE', 'COLLATE']
/** What a DROP statement removes. */
const dropKinds = ['TABLE', 'VIEW', 'MATERIALIZED VIEW', 'EXTERNAL TABLE', 'SNAPSHOT TABLE', 'SCHEMA', 'EXTERNAL SCHEMA', 'FUNCTION', 'TEMP FUNCTION',
  'TABLE FUNCTION', 'PROCEDURE', 'MODEL', 'ROW ACCESS POLICY', 'ALL ROW ACCESS POLICIES', 'SEARCH INDEX', 'VECTOR INDEX', 'CAPACITY', 'RESERVATION', 'ASSIGNMENT']
/** What follows a table constraint's column list: `PRIMARY KEY (a) NOT ENFORCED`. */
const constraintTails = ['NOT ENFORCED', 'ENFORCED']
/** Words after which a column's definition needs more before an option: an expression, a name, a parenthesis. */
const optionBlockers = new Set(['DEFAULT', 'COLLATE', 'REFERENCES', 'OPTIONS', 'PRIMARY', 'FOREIGN', 'AS', 'AND', 'OR'])

/**
 * The only keywords that can come at `first`: a column's options after its type (`CREATE TABLE d.t (a INT64 |`,
 * `ALTER TABLE d.t ADD COLUMN a STRING |`), NULL after its NOT, DEFAULT after a declared variable's type, ENFORCED after a
 * table constraint's column list (`PRIMARY KEY (a) NOT |`), a MERGE's actions after `WHEN [NOT] MATCHED ... THEN`, what DROP
 * removes, and a window's sort words and frame after its ORDER BY item.
 */
function keywordsAt(statement: Statement, first: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  const previous = prevAtLevel(statement, first, open)
  if (previous < 0) return
  if (isWord(toks[previous], 'THEN') && open < 0 && isWord(toks[0], 'MERGE')) {
    for (let at = prevAtLevel(statement, previous, open); at >= 0; at = prevAtLevel(statement, at, open)) {
      if (isWord(toks[at], 'THEN', 'CASE', 'END')) return
      if (isWord(toks[at], 'WHEN')) {
        const next = isWord(toks[at + 1], 'NOT') ? at + 2 : at + 1
        return isWord(toks[next], 'MATCHED') ? mergeActions : undefined
      }
    }
    return
  }
  const token = toks[previous]
  if (nameOnlyAt(statement, previous, open)) return []
  // DROP |: the statement's first word, so a later statement's word never takes this list.
  // A script block's statement (`BEGIN⏎DROP |`) starts after its BEGIN.
  if ((previous === 0 || isWord(statement.toks[previous - 1], 'BEGIN')) && open < 0 && isWord(token, 'DROP')) return dropKinds
  const alterWords = alterTableKeywordsAt(statement, previous, open)
  if (alterWords) return alterWords
  const frame = windowFrameKeywordsAt(statement, previous, open)
  if (frame) return frame
  const sorts = windowSortKeywordsAt(statement, previous, first, open)
  if (sorts) return sorts
  const columnTails = columnConstraintTailsAt(statement, previous, first, open)
  if (columnTails) return columnTails
  if (open < 0) {
    const tails = addedConstraintTails(statement, previous, first)
    if (tails) return tails
  }
  // A closed parenthesis shows at this level as its `(` (`NUMERIC(10, 2) |`).
  if (token.kind === 'punctuation' && !isPunct(token, '>') && !isClosedGroup(statement, previous, first)) return
  if (token.kind === 'word' && optionBlockers.has(token.upper)) return
  // Walk back over the definition to its start: the column list's `(` or comma, ADD COLUMN [IF NOT EXISTS], or DECLARE's names.
  let angles = 0, at = previous
  for (; at >= 0; at = prevAtLevel(statement, at, open)) {
    if (isPunct(toks[at], '>')) angles++
    else if (isPunct(toks[at], '<')) angles--
    else if (angles === 0 && (isPunct(toks[at], ',', ';') || isWord(toks[at], 'COLUMN', 'EXISTS', 'DECLARE'))) break
  }
  const name = at < 0 ? open + 1 : at + 1
  const typeAt = name + 1
  // A table constraint (`PRIMARY KEY (a)`, `CONSTRAINT fk FOREIGN KEY ...`) is no column; after its column list it is enforced or not.
  if (isWord(toks[name], 'PRIMARY', 'FOREIGN', 'CONSTRAINT')) {
    if (open < 0 || !(at < 0 || isPunct(toks[at], ',')) || opensDefinition(statement, open) !== 'table') return
    return constraintTailsAt(statement, previous, first, open)
  }
  if (!isName(toks[name]) || typeAt > previous || !isName(toks[typeAt])) return
  const options = isWord(token, 'NOT') ? ['NULL'] : columnOptions
  if (open >= 0) return (at < 0 || isPunct(toks[at], ',')) && opensDefinition(statement, open) === 'table' ? options : undefined
  if (at >= 0 && isWord(toks[at], 'DECLARE')) {
    // DEFAULT once: `DECLARE a INT64 DEFAULT 1 |` takes no second one.
    for (let i = typeAt; i <= previous; i++) if (isWord(toks[i], 'DEFAULT')) return
    return isWord(token, 'NOT') ? undefined : ['DEFAULT']
  }
  return at >= 0 && columnNamePlace(statement, name, open) === 'added' ? options : undefined
}

/** After `ALTER TABLE ... ADD [CONSTRAINT c] PRIMARY KEY (a) |` or its FOREIGN KEY: REFERENCES, ENFORCED or NOT ENFORCED (`constraintTailsAt`). */
function addedConstraintTails(statement: Statement, previous: number, first: number): readonly string[] | undefined {
  const { toks } = statement
  for (let at = previous; at >= 0; at = prevAtLevel(statement, at, -1)) {
    if (isPunct(toks[at], ',', ';')) return
    if (!isWord(toks[at], 'PRIMARY', 'FOREIGN', 'CONSTRAINT') || !isWord(toks[prevAtLevel(statement, at, -1)], 'ADD')) continue
    return constraintTailsAt(statement, previous, first, -1)
  }
  return undefined
}

/**
 * After a table constraint's closed column list: REFERENCES after a FOREIGN KEY's, and after a PRIMARY KEY's or the referenced
 * table's (`REFERENCES d.t (a) |`) ENFORCED or NOT ENFORCED; ENFORCED after their NOT.
 */
function constraintTailsAt(statement: Statement, previous: number, first: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  const not = isWord(toks[previous], 'NOT')
  const group = not ? prevAtLevel(statement, previous, open) : previous
  if (group < 0 || !isClosedGroup(statement, group, first)) return
  const before = prevAtLevel(statement, group, open)
  if (isWord(toks[before], 'KEY')) {
    const kind = prevAtLevel(statement, before, open)
    if (isWord(toks[kind], 'FOREIGN')) return not ? [] : ['REFERENCES']
    return isWord(toks[kind], 'PRIMARY') ? (not ? ['ENFORCED'] : constraintTails) : undefined
  }
  let at = before
  while (at >= 0 && !isWord(toks[at], 'REFERENCES') && (isName(toks[at]) || isPiece(toks[at]) || isPunct(toks[at], '.', '-'))) at = prevAtLevel(statement, at, open)
  return at !== before && at >= 0 && isWord(toks[at], 'REFERENCES') ? (not ? ['ENFORCED'] : constraintTails) : undefined
}

/**
 * Only a name can go after `previous`, so nothing is listed: a schema's after CREATE, ALTER or DROP SCHEMA [IF [NOT] EXISTS], a
 * column's after DROP, ALTER or RENAME COLUMN [IF EXISTS], and a label after LEAVE, CONTINUE, ITERATE or BREAK where a statement
 * starts (first, or after a block's LOOP, DO, BEGIN, THEN, ELSE or REPEAT, or a label's colon).
 */
function nameOnlyAt(statement: Statement, previous: number, open: number): boolean {
  const { toks } = statement
  if (open < 0 && isWord(toks[previous], 'LEAVE', 'CONTINUE', 'ITERATE', 'BREAK')) {
    const opener = prevAtLevel(statement, previous, open)
    // THEN and ELSE open a block in an IF or a CASE statement, not in a CASE expression.
    if (opener < 0 || isWord(toks[opener], 'LOOP', 'DO', 'BEGIN') || isWord(toks[opener], 'REPEAT') || isPunct(toks[opener], ':')
      || (isWord(toks[opener], 'THEN', 'ELSE') && !inCaseExpression(statement, opener, open))) return true
  }
  let named = previous
  if (isWord(toks[named], 'EXISTS')) {
    named = prevAtLevel(statement, named, open)
    if (isWord(toks[named], 'NOT')) named = prevAtLevel(statement, named, open)
    if (!isWord(toks[named], 'IF')) return false
    named = prevAtLevel(statement, named, open)
  }
  const owner = named >= 0 ? prevAtLevel(statement, named, open) : -1
  if (isWord(toks[named], 'SCHEMA') && owner === 0 && isWord(toks[0], 'CREATE', 'ALTER', 'DROP')) return true
  return isWord(toks[named], 'COLUMN') && isWord(toks[owner], 'DROP', 'ALTER', 'RENAME') && isWord(toks[0], 'ALTER')
}

/** The `(` at `open` holds a window: `OVER (`, or a WINDOW clause's `w AS (` (a second CTE's `, b AS (` leads back to WITH instead). */
function ownsWindow(toks: readonly Tok[], open: number): boolean {
  if (open < 1) return false
  if (isWord(toks[open - 1], 'OVER')) return true
  let as = open - 1
  for (;;) {
    if (!isWord(toks[as], 'AS') || !isName(toks[as - 1])) return false
    const clause = as - 2
    if (isWord(toks[clause], 'WINDOW')) return true
    if (!isPunct(toks[clause], ',') || !isPunct(toks[clause - 1], ')')) return false
    let depth = 0, i = clause - 1
    for (; i >= 0; i--) {
      if (isPunct(toks[i], ')')) depth++
      else if (isPunct(toks[i], '(') && --depth === 0) break
    }
    as = i - 1
  }
}

/** The ROWS or RANGE at `unit` opens a frame. Both are reserved in GoogleSQL, so unquoted they are a column only after a dot (`o.rows`). */
function endsFrameItem(statement: Statement, unit: number, open: number): boolean {
  const item = prevAtLevel(statement, unit, open)
  return !(item > open && isPunct(statement.toks[item], '.', ','))
}

/** `at` is inside a CASE expression: the nearest unclosed CASE before it does not start a statement or a block. */
function inCaseExpression(statement: Statement, at: number, open: number): boolean {
  const { toks } = statement
  let ends = 0
  for (let i = prevAtLevel(statement, at, open); i >= 0; i = prevAtLevel(statement, i, open)) {
    // END IF, END LOOP and the like close blocks, not a CASE; END CASE closes a CASE statement.
    if (isWord(toks[i], 'END') && !isWord(toks[i + 1], 'IF', 'LOOP', 'WHILE') && !isWord(toks[i + 1], 'REPEAT', 'FOR')) ends++
    else if (isWord(toks[i], 'CASE') && !isWord(toks[i - 1], 'END')) {
      if (ends > 0) { ends--; continue }
      const before = prevAtLevel(statement, i, open)
      if (before < 0 || isWord(toks[before], 'LOOP', 'DO', 'BEGIN', 'REPEAT') || isPunct(toks[before], ':')) return false
      // A CASE after THEN or ELSE is a statement only when that THEN or ELSE is itself a statement's.
      return isWord(toks[before], 'THEN', 'ELSE') ? inCaseExpression(statement, before, open) : true
    }
  }
  return false
}

/**
 * ALTER TABLE's words: what ADD adds, COLUMN after DROP, ALTER or RENAME, and what ALTER COLUMN a SET takes; an ALTER VIEW takes
 * only ALTER COLUMN and SET OPTIONS, a materialized view only SET OPTIONS. An action's word counts only right after the table's name or a comma between actions, so
 * a column named add or alter (`RENAME COLUMN add |`) is no action.
 */
function alterTableKeywordsAt(statement: Statement, previous: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  const view = isWord(toks[1], 'VIEW')
  const materialized = isWord(toks[1], 'MATERIALIZED') && isWord(toks[2], 'VIEW')
  if (open >= 0 || !isWord(toks[0], 'ALTER') || !(isWord(toks[1], 'TABLE') || view || materialized)) return
  const before = prevAtLevel(statement, previous, open)
  // The table's name: after ALTER TABLE [IF EXISTS], dotted (and dashed in a project's id).
  const kindEnd = materialized ? 3 : 2
  let nameEnd = isWord(toks[kindEnd], 'IF') && isWord(toks[kindEnd + 1], 'EXISTS') ? kindEnd + 2 : kindEnd
  if (!isName(toks[nameEnd])) return
  while ((isPunct(toks[nameEnd + 1], '.') || (isPunct(toks[nameEnd + 1], '-') && toks[nameEnd + 1].start === toks[nameEnd].end))
    && (isPiece(toks[nameEnd + 2]) || toks[nameEnd + 2]?.kind === 'quotedIdentifier')) nameEnd += 2
  const action = before === nameEnd || (before > nameEnd && isPunct(toks[before], ','))
  // ALTER TABLE|VIEW|MATERIALIZED VIEW d.x SET |
  if (isWord(toks[previous], 'SET') && action) return view || materialized ? ['OPTIONS'] : ['OPTIONS', 'DEFAULT COLLATE']
  if (materialized) return
  // ALTER COLUMN [IF EXISTS] a: the column's ALTER COLUMN.
  const columnOf = (name: number) => {
    let column = prevAtLevel(statement, name, open)
    if (isWord(toks[column], 'EXISTS') && isWord(toks[prevAtLevel(statement, column, open)], 'IF')) column = prevAtLevel(statement, prevAtLevel(statement, column, open), open)
    return isWord(toks[column], 'COLUMN')
  }
  if (view) {
    if (isWord(toks[previous], 'ALTER') && action) return ['COLUMN']
    return isWord(toks[previous], 'SET') && before >= 0 && isName(toks[before]) && columnOf(before) ? ['OPTIONS'] : undefined
  }
  // ALTER TABLE d.t ADD |, ADD COLUMN a INT64, ADD |
  if (isWord(toks[previous], 'ADD') && action) return ['COLUMN', 'CONSTRAINT', 'PRIMARY KEY', 'FOREIGN KEY']
  // ALTER COLUMN a DROP |: its default or NOT NULL.
  if (isWord(toks[previous], 'DROP') && before >= 0 && isName(toks[before])) {
    let column = prevAtLevel(statement, before, open)
    // COLUMN IF EXISTS a DROP; an `ALTER TABLE IF EXISTS t DROP` is the table's.
    if (isWord(toks[column], 'EXISTS') && isWord(toks[prevAtLevel(statement, column, open)], 'IF')) column = prevAtLevel(statement, prevAtLevel(statement, column, open), open)
    if (isWord(toks[column], 'COLUMN')) return ['DEFAULT', 'NOT NULL']
  }
  // ALTER TABLE d.t DROP |: a column or a constraint. A table name ends before DROP, so DROP is not its first word.
  if (isWord(toks[previous], 'DROP') && action) return ['COLUMN', 'CONSTRAINT', 'PRIMARY KEY']
  if (isWord(toks[previous], 'ALTER', 'RENAME') && action) return isWord(toks[previous], 'ALTER') ? ['COLUMN'] : ['COLUMN', 'TO']
  // ALTER COLUMN a SET |
  if (isWord(toks[previous], 'SET') && before >= 0 && isName(toks[before]) && columnOf(before))
    return ['DATA TYPE', 'DEFAULT', 'OPTIONS']
  return
}

/** A window frame's keywords in `OVER (... ROWS | RANGE ...)`: BETWEEN, UNBOUNDED, CURRENT ROW, PRECEDING, FOLLOWING. */
function windowFrameKeywordsAt(statement: Statement, previous: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  // OVER (, or a WINDOW clause's `w AS (`.
  if (!ownsWindow(toks, open)) return
  let unit = -1
  for (let at = previous; at >= 0 && at > open; at = prevAtLevel(statement, at, open)) if (isWord(toks[at], 'ROWS', 'RANGE') && endsFrameItem(statement, at, open)) { unit = at; break }
  if (unit < 0) return
  const token = toks[previous]
  if (previous === unit) return ['BETWEEN', 'UNBOUNDED PRECEDING', 'CURRENT ROW']
  if (isWord(token, 'BETWEEN')) return ['UNBOUNDED PRECEDING', 'CURRENT ROW']
  if (isWord(token, 'AND')) return ['UNBOUNDED FOLLOWING', 'CURRENT ROW']
  if (isWord(token, 'UNBOUNDED') || token.kind === 'number') return ['PRECEDING', 'FOLLOWING']
  if (isWord(token, 'CURRENT')) return ['ROW']
  return
}

/**
 * After a finished ORDER BY item in a window with no frame yet (`OVER (ORDER BY b |`): ASC, DESC, NULLS FIRST or LAST, then ROWS or
 * RANGE, and the words an item's expression may go on with (`IS`, `AND`, `COLLATE`); FIRST or LAST after NULLS. Never inside an open
 * CASE, a PARTITION BY list, after `INTERVAL n` (whose date part follows) or in a query's own ORDER BY.
 */
function windowSortKeywordsAt(statement: Statement, previous: number, first: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  if (!ownsWindow(toks, open)) return
  const token = toks[previous]
  // A field after a dot (`x.nulls`, `x.desc`) is a value, never the keyword.
  const field = previous > 0 && isPunct(toks[previous - 1], '.')
  if (!field && isWord(token, 'NULLS')) return ['FIRST', 'LAST']
  const frame = ['ROWS', 'RANGE']
  let words: readonly string[]
  if (!field && isWord(token, 'FIRST', 'LAST') && isWord(toks[prevAtLevel(statement, previous, open)], 'NULLS')) words = frame
  else if (!field && isWord(token, 'ASC', 'DESC')) words = ['NULLS FIRST', 'NULLS LAST', ...frame]
  // A CASE's END ends an item too.
  // A reserved word other than a value (IS, AND, CASE, COLLATE) leaves the expression open.
  else if (field || token.kind === 'quotedIdentifier' || (token.kind === 'word' && (!reserved.has(token.upper) || valueWords.has(token.upper))) || token.kind === 'number'
    || token.kind === 'string' || isClosedGroup(statement, previous, first)) {
    if (isWord(toks[prevAtLevel(statement, previous, open)], 'INTERVAL')) return
    words = ['ASC', 'DESC', 'NULLS FIRST', 'NULLS LAST', ...frame, ...windowItemOperators]
  } else return
  // The item belongs to this window's ORDER BY: walk back at its level to ORDER BY, past no frame, PARTITION BY or open CASE.
  let ends = isWord(token, 'END') && !field ? 1 : 0
  // A field after a dot (`x.rows`, `x.end`) is no keyword in either walk.
  const fieldAt = (at: number) => at > 0 && isPunct(toks[at - 1], '.')
  // An open BETWEEN (no AND yet) takes only its AND.
  let between = false
  for (let at = prevAtLevel(statement, previous, open); at > open; at = prevAtLevel(statement, at, open)) {
    const word = toks[at]
    if (fieldAt(at)) continue
    if (isWord(word, 'AND')) break
    if (isWord(word, 'BETWEEN')) { between = true; break }
    if (isWord(word, 'BY', 'ROWS', 'RANGE', 'PARTITION') || isPunct(word, ',')) break
  }
  if (between) words = ['AND']
  for (let at = prevAtLevel(statement, previous, open); at > open; at = prevAtLevel(statement, at, open)) {
    const word = toks[at]
    if (fieldAt(at)) continue
    if (isWord(word, 'END')) ends++
    else if (isWord(word, 'CASE') && ends-- === 0) return
    else if (isWord(word, 'ROWS', 'RANGE', 'PARTITION')) return
    else if (isWord(word, 'BY') && isWord(toks[prevAtLevel(statement, at, open)], 'ORDER')) return words
  }
  return
}

/** A column's own constraint tails: `a INT64 PRIMARY KEY |` and `a INT64 REFERENCES d.u (a) |` take ENFORCED or NOT ENFORCED. */
function columnConstraintTailsAt(statement: Statement, previous: number, first: number, open: number): readonly string[] | undefined {
  const { toks } = statement
  const not = isWord(toks[previous], 'NOT')
  const end = not ? prevAtLevel(statement, previous, open) : previous
  if (isWord(toks[end], 'KEY')) {
    const primary = prevAtLevel(statement, end, open)
    if (!isWord(toks[primary], 'PRIMARY')) return
    // A column's type before it, not a table constraint's start (`, PRIMARY KEY`, `ADD PRIMARY KEY`, `CONSTRAINT pk PRIMARY KEY`).
    const type = prevAtLevel(statement, primary, open)
    if (type < 0 || isPunct(toks[type], ',', '(') || isWord(toks[type], 'ADD') || isWord(toks[prevAtLevel(statement, type, open)], 'CONSTRAINT')) return
    return not ? ['ENFORCED'] : constraintTails
  }
  const group = end
  if (group < 0 || !isClosedGroup(statement, group, first)) return
  const before = prevAtLevel(statement, group, open)
  if (isWord(toks[before], 'KEY')) return
  return constraintTailsAt(statement, previous, first, open)
}

/** Where a name that starts at token `first` (or the caret, when `first` is the next token) sits: a table name, an alias, or an expression. */
function placeOf(statement: Statement, first: number, open: number): 'object' | 'alias' | 'afterFromTable' | 'expression' | 'statementStart' {
  const { toks } = statement
  const before = prevAtLevel(statement, first, open)
  const previous = before >= 0 ? toks[before] : undefined
  if (!previous) return open < 0 || statement.isQuery(open) ? 'statementStart' : 'expression'
  const from = fromPlace(statement, first, open)
  if (from?.kind === 'items' && inSystemTimeHeader(statement, before, open)) return 'expression'
  if (isWord(previous, 'AS')) return 'alias'
  // Inside a call or other parenthesis that holds no query, FROM is an argument's (EXTRACT(YEAR FROM placed)).
  if (open >= 0 && !statement.isQuery(open)) return 'expression'
  // MERGE's `WHEN MATCHED THEN DELETE` names no table.
  if (previous.kind === 'word' && objectWords.has(previous.upper) && !(previous.upper === 'DELETE' && isWord(toks[prevAtLevel(statement, before, open)], 'THEN') && isWord(toks[open + 1] ?? toks[0], 'MERGE'))) return 'object'
  if (isWord(previous, 'USING') && isWord(toks[open + 1] ?? toks[0], 'MERGE')) return 'object'
  if (isPunct(previous, ',') && from) return 'object'
  // After a table, its alias, a subquery, or a table-operator/time-travel suffix in FROM: an alias or the next clause's keyword.
  const prevBefore = before >= 0 ? prevAtLevel(statement, before, open) : -1
  if (from?.kind === 'items' && (isName(previous) || (isPiece(previous) && prevBefore >= 0 && isPunct(toks[prevBefore], '-', '.')) || (before >= 0 && isPunct(toks[before], '*') && prevBefore >= 0 && isPiece(toks[prevBefore]) && toks[prevBefore].end === toks[before].start) || isClosedGroup(statement, before, first) || (before >= 0 && valueEnds.has(toks[before].kind) && systemTimeBefore(statement, before, open) >= 0))) return 'afterFromTable'
  return 'expression'
}

/** Values that are reserved words, which a select item can end with (`SELECT NULL n`); END ends a CASE expression. */
const valueWords = new Set(['NULL', 'TRUE', 'FALSE', 'END'])
const endsValue = (statement: Statement, index: number, first: number): boolean => {
  const token = statement.toks[index]
  return isClosedGroup(statement, index, first) || (valueEnds.has(token.kind) && !(token.kind === 'word' && reserved.has(token.upper) && !valueWords.has(token.upper)))
}

/**
 * Whether the word at `first` follows a complete select item without an alias (`SELECT COUNT(*) n`, `SELECT a.b x`), where
 * it is that item's alias or the next clause's keyword. Inside a CASE expression the next word is WHEN, THEN, ELSE or END.
 */
function isSelectItemEnd(statement: Statement, first: number, open: number, wordStart: number): boolean {
  const { toks } = statement
  if (open >= 0 && !statement.isQuery(open)) return false
  const before = prevAtLevel(statement, first, open)
  // An alias stands apart from what it names: `x-1abc` is one expression.
  // An array literal or subscript (`[1, 2] arr`, `x[0] v`) ends a value too.
  const closesBracket = before >= 0 && isPunct(toks[before], ']')
  if (before < 0 || toks[before].end >= wordStart || !(closesBracket || endsValue(statement, before, first))) return false
  const prevBefore = prevAtLevel(statement, before, open)
  // After `x AS a` or `x a`, the item already has its alias; a dotted name's last part (`a.b`) follows a dot, and END a CASE.
  if (prevBefore >= 0 && !closesBracket && !isClosedGroup(statement, before, first) && !isWord(toks[before], 'END') && (isWord(toks[prevBefore], 'AS') || isPunct(toks[prevBefore], ']') || endsValue(statement, prevBefore, before))) return false
  let ends = 0
  for (let at = before; at >= 0; at = prevAtLevel(statement, at, open)) {
    const token = toks[at]
    if (token.kind !== 'word') continue
    if (token.upper === 'END') ends++
    else if (token.upper === 'CASE' && ends-- === 0) return false
    else if (token.upper === 'SELECT') return true
    else if (selectEnd.has(token.upper)) return false
  }
  return false
}

/** Whether `CROSS` or `NATURAL` (e.g. `CROSS JOIN`, `NATURAL LEFT OUTER JOIN`) forbids `ON`/`USING` for `JOIN` at `joinIndex`. */
function isConditionlessJoin(statement: Statement, joinIndex: number, open: number): boolean {
  const { toks } = statement
  let at = prevAtLevel(statement, joinIndex, open)
  while (at >= 0) {
    const token = toks[at]
    if (token.kind !== 'word' || token.upper === 'JOIN' || !joinWords.has(token.upper)) return false
    if (token.upper === 'CROSS' || token.upper === 'NATURAL') return true
    at = prevAtLevel(statement, at, open)
  }
  return false
}

/** Whether token `index` is in its block's FROM clause: among its items (and whether directly after JOIN), or in a join's ON or USING condition. */
function fromPlace(statement: Statement, index: number, open: number): { readonly kind: 'items' | 'condition'; readonly inJoin: boolean; readonly mergeUsing?: boolean } | undefined {
  const { toks } = statement
  const merge = isWord(toks[open + 1] ?? toks[0], 'MERGE')
  let condition = false
  let sawComma = false
  let sawClosedUsing = false
  let lastAtLevel = -1
  let caseDepth = 0
  for (let at = index - 1; at > open; at--) {
    if (statement.parent[at] !== open) continue
    const token = toks[at]
    const prevLast = lastAtLevel
    lastAtLevel = at
    if (token.kind === 'word' && token.upper === 'END') { caseDepth++; continue }
    if (caseDepth > 0) {
      if (token.kind === 'word' && token.upper === 'CASE') caseDepth--
      else if (token.kind === 'word' && (token.upper === 'FROM' || token.upper === 'JOIN' || (fromEnd.has(token.upper) && token.upper !== 'WHEN'))) return
      continue
    }
    if (token.kind === 'word' && token.upper === 'CASE') return
    if (isPunct(token, ',')) { sawComma = true; continue }
    if (token.kind !== 'word') continue
    if (token.upper === 'FROM' || token.upper === 'JOIN' || (token.upper === 'USING' && merge)) {
      const inJoin = !sawComma && !sawClosedUsing && token.upper === 'JOIN' && !isConditionlessJoin(statement, at, open)
      return { kind: !sawComma && condition ? 'condition' : 'items', inJoin, ...!sawComma && token.upper === 'USING' && merge ? { mergeUsing: true } : {} }
    }
    if (!sawComma && token.upper === 'ON') condition = true
    else if (!sawComma && token.upper === 'USING') {
      if (prevLast >= 0 && isPunct(toks[prevLast], '(') && statement.match[prevLast] < index) sawClosedUsing = true
      else condition = true
    } else if (token.upper === 'WITH') {
      if (!isWord(toks[prevLast], 'OFFSET')) return
    } else if (token.upper === 'PIVOT' || token.upper === 'UNPIVOT') {
      if (!(prevLast >= 0 && isPunct(toks[prevLast], '(') && statement.match[prevLast] < index)) return
    } else if (fromEnd.has(token.upper)) return
  }
}

/** The name chain that ends just before token or position `end`: the parts written before the one typed, and its first token. */
function chainBefore(statement: Statement, end: number, allowDigitSegment = false): { parts: string[]; first: number; usedDigitSegment: boolean } | undefined {
  const { toks, text } = statement
  const reversed: string[][] = []
  let at = end - 1
  let usedDigitSegment = false
  if (!isPunct(toks[at], '.')) return { parts: [], first: end, usedDigitSegment }
  while (isPunct(toks[at], '.')) {
    const prev = toks[at - 1]
    if (!prev) return undefined
    if (prev.kind === 'quotedIdentifier') {
      if (prev.open) return undefined
      reversed.push(partsOf(prev))
      at -= 2
      continue
    }
    if (!isPiece(prev)) return undefined
    const [lo, hi] = segmentSpan(toks, at - 1)
    if (toks[lo].kind === 'number') {
      if (!allowDigitSegment || !isPunct(toks[lo - 1], '.') || toks[lo - 1].end !== toks[lo].start) return undefined
      usedDigitSegment = true
    } else if (lo < hi) {
      for (let k = lo + 1; k <= hi; k++) {
        if (toks[k].kind === 'number') { usedDigitSegment = true; break }
      }
    }
    reversed.push([text.slice(toks[lo].start, toks[hi].end)])
    at = lo - 1
  }
  return { parts: reversed.reverse().flat(), first: at + 1, usedDigitSegment }
}

/** Attaches `parenAhead` / `angleAhead` when `(` or `<` already follows `word` on the same line, without slicing the document. */
function withAheadFlags(text: string, offset: number, word: CompletionWord): CompletionWord {
  let at = Math.max(word.end, offset)
  if (word.quoted && text.charCodeAt(at) === 96) at++
  while (at < text.length) {
    const code = text.charCodeAt(at)
    if (code === 32 || code === 9) { at++; continue }
    if (code === 40) return { ...word, parenAhead: true }
    if (code === 60) return { ...word, angleAhead: true }
    return word
  }
  return word
}

/** Whether an unclosed `[` sits at `open`'s level before token `endIndex` (e.g. inside an array literal `[1, |]`). */
function hasUnclosedSquareBracket(statement: Statement, open: number, endIndex: number): boolean {
  let depth = 0
  for (const index of statement.top(open)) {
    if (index >= endIndex) break
    const token = statement.toks[index]
    if (isPunct(token, '[')) depth++
    else if (isPunct(token, ']') && depth > 0) depth--
  }
  return depth > 0
}

/** What completion finds at `offset` in `text`. */
export function readGoogleSqlCompletion(text: string, offset: number, preScanned?: GoogleSqlDocumentScan): CompletionRead {
  const statement = new Statement(text, offset, preScanned)
  const { toks, inside } = statement
  const none = (word: CompletionWord): CompletionRead => ({ site: { kind: 'none' }, scope: { sources: [], ctes: [] }, word })
  const empty: CompletionWord = { start: offset, end: offset, typed: '', quoted: false }
  if (inside && inside.kind !== 'quotedIdentifier') return none(empty)
  // The token the caret is in or at the end of, and the word it types.
  let word = empty, next = toks.findIndex(token => token.start >= offset), qualifier: string[] = []
  if (next < 0) next = toks.length
  const current = next > 0 && toks[next - 1].start < offset && offset <= toks[next - 1].end ? next - 1 : -1
  // System variables (`@@`, `@@project_id`, `@@script.`, `@@script.bytes_billed`) and single `@` parameter guard.
  if (current >= 0) {
    const token = toks[current]
    if (token.kind === 'punctuation' && token.text === '@' && offset === token.end) {
      const prev = toks[current - 1]
      const prev2 = toks[current - 2]
      const threeAts = prev && prev2 && prev2.kind === 'punctuation' && prev2.text === '@' && prev2.end === prev.start
      if (prev && prev.kind === 'punctuation' && prev.text === '@' && prev.end === token.start && !threeAts) {
        const sysWord: CompletionWord = { start: prev.start, end: token.end, typed: '@@', quoted: false }
        return { site: { kind: 'systemVar' }, scope: scopeAt(statement, statement.parentAt(sysWord.start), offset), word: sysWord }
      }
      return none(empty)
    }
    if (token.kind === 'systemVariable') {
      const beforeCaret = text.slice(token.start, offset)
      const dot = beforeCaret.lastIndexOf('.')
      if (dot >= 2) {
        const qualParts = beforeCaret.slice(2, dot).split('.')
        const partStart = token.start + dot + 1
        const nextDot = token.text.indexOf('.', dot + 1)
        const partEnd = nextDot < 0 ? token.end : token.start + nextDot
        const sysWord: CompletionWord = { start: partStart, end: partEnd, typed: text.slice(partStart, offset), quoted: false }
        return { site: { kind: 'systemVar', qualifier: qualParts }, scope: scopeAt(statement, statement.parentAt(token.start), offset), word: sysWord }
      }
      const sysWord: CompletionWord = { start: token.start, end: token.end, typed: beforeCaret, quoted: false }
      return { site: { kind: 'systemVar' }, scope: scopeAt(statement, statement.parentAt(token.start), offset), word: sysWord }
    }
    if (token.kind === 'punctuation' && token.text === '.' && offset === token.end) {
      const prev = toks[current - 1]
      if (prev?.kind === 'systemVariable' && prev.end === token.start) {
        const qualParts = prev.text.slice(2).split('.')
        return { site: { kind: 'systemVar', qualifier: qualParts }, scope: scopeAt(statement, statement.parentAt(prev.start), offset), word: empty }
      }
    }
  }
  // A dashed or digit-starting unquoted segment where a table goes (FROM my-pro, FROM my-proj.123, FROM my-proj.2024_sales).
  const at = current >= 0 && isPiece(toks[current]) ? current : -1
  const leftOf = at >= 0 ? at : next
  const startsAt = at >= 0 ? toks[at].start : offset
  if (isPunct(toks[leftOf - 1], '-') && toks[leftOf - 1].end === startsAt && isPiece(toks[leftOf - 2]) && toks[leftOf - 2].end === toks[leftOf - 1].start) {
    const [lo] = segmentSpan(toks, leftOf - 2)
    if (toks[lo].kind === 'word' || (isPunct(toks[lo - 1], '.') && toks[lo - 1].end === toks[lo].start)) {
      const open = statement.parentAt(toks[lo].start)
      const chain = chainBefore(statement, lo, true)
      if (chain && placeOf(statement, chain.first, open) === 'object') {
        const right = at >= 0 ? at : (next < toks.length && isPiece(toks[next]) && toks[next].start === offset ? next : -1)
        const end = right >= 0 ? toks[segmentSpan(toks, right)[1]].end : offset
        word = withAheadFlags(text, offset, { start: toks[lo].start, end, typed: text.slice(toks[lo].start, offset), quoted: false })
        const site: CompletionSite = chain.parts.length >= 1 && chain.parts.at(-1)!.toUpperCase() === 'INFORMATION_SCHEMA'
          ? { kind: 'infoSchema', qualifier: chain.parts.slice(0, -1) }
          : { kind: 'object', qualifier: chain.parts }
        return { site, scope: scopeAt(statement, open, offset), word }
      }
    }
  }
  if (current >= 0) {
    const token = toks[current]
    if (isPiece(token)) {
      const [lo, hi] = segmentSpan(toks, current)
      if (toks[lo].kind === 'number') {
        if (isPunct(toks[lo - 1], '.') && toks[lo - 1].end === toks[lo].start) {
          const open = statement.parentAt(toks[lo].start)
          const chain = chainBefore(statement, lo, true)
          if (chain && placeOf(statement, chain.first, open) === 'object') {
            word = withAheadFlags(text, offset, { start: toks[lo].start, end: toks[hi].end, typed: text.slice(toks[lo].start, offset), quoted: false })
            return { site: { kind: 'object', qualifier: chain.parts }, scope: scopeAt(statement, open, offset), word }
          }
        }
        return none(empty)
      }
      if (lo < hi) {
        const open = statement.parentAt(toks[lo].start)
        const chain = chainBefore(statement, lo, true)
        if (chain && placeOf(statement, chain.first, open) === 'object') {
          word = withAheadFlags(text, offset, { start: toks[lo].start, end: toks[hi].end, typed: text.slice(toks[lo].start, offset), quoted: false })
          return { site: { kind: 'object', qualifier: chain.parts }, scope: scopeAt(statement, open, offset), word }
        }
      }
    }
    if (token.kind === 'number' || token.kind === 'string' || token.kind === 'parameter') return none(empty)
    if (token.kind === 'word') { word = { start: token.start, end: token.end, typed: text.slice(token.start, offset), quoted: false }; next = current }
    else if (token.kind === 'quotedIdentifier' && (offset < token.end || token.open)) {
      // Inside backticks: the dotted path before the caret qualifies the part being typed; unclosed backticks stop at whitespace.
      const rawBodyEnd = token.open ? token.end : token.end - 1
      const rawBody = text.slice(token.start + 1, rawBodyEnd)
      const firstSpace = token.open ? rawBody.search(/\s/) : -1
      if (token.open && firstSpace >= 0 && offset > token.start + 1 + firstSpace) return none(empty)
      const bodyEnd = firstSpace >= 0 ? Math.max(offset, token.start + 1 + firstSpace) : rawBodyEnd
      const body = firstSpace >= 0 ? rawBody.slice(0, firstSpace) : rawBody
      const before = text.slice(token.start + 1, offset)
      const fullDomain = domainProjectPrefix(body)
      if (fullDomain && before.length <= fullDomain.length) {
        const start = token.start + 1
        const endOffset = token.start + 1 + fullDomain.length
        qualifier = []
        word = { start, end: endOffset, typed: before, quoted: true }
      } else {
        const dot = before.lastIndexOf('.')
        const start = token.start + 1 + dot + 1
        // An unclosed backtick's part ends at a dot, or (its closing backtick not typed yet) at the first space.
        const after = text.slice(offset, bodyEnd).search(token.open ? /[.\s]/ : /\./)
        qualifier = dot < 0 ? [] : splitQuotedParts(before.slice(0, dot))
        word = { start, end: after < 0 ? bodyEnd : offset + after, typed: text.slice(start, offset), quoted: true }
      }
      next = current
    }
  }
  const chain = chainBefore(statement, next, true)
  if (!chain) return none(word)
  const parts = [...chain.parts, ...qualifier]
  const open = statement.parentAt(word.start)
  if (!parts.length && pipeAt(toks, chain.first - 2)) {
    return { site: { kind: 'keywords', keywords: pipeOperators }, scope: { sources: [], ctes: [] }, word }
  }
  const place = placeOf(statement, chain.first, open)
  if (chain.usedDigitSegment && place !== 'object') return none(word)
  const scope = scopeAt(statement, open, offset)
  const inUnnest = open >= 0 && isWord(toks[open - 1], 'UNNEST')
  let site: CompletionSite
  let qualifierStart: number | undefined
  let preferArray: boolean | undefined
  if (place !== 'object' && !parts.length && isTypePosition(statement, chain.first, open)) site = { kind: 'castType' }
  else if (place === 'object') {
    if (current >= 0 && isPiece(toks[current])) word = { ...word, end: toks[segmentSpan(toks, current)[1]].end }
    site = parts.length >= 1 && parts.at(-1)!.toUpperCase() === 'INFORMATION_SCHEMA'
      ? { kind: 'infoSchema', qualifier: parts.slice(0, -1) }
      : { kind: 'object', qualifier: parts }
  }
  else if (place === 'alias') site = open >= 0 && toks[open - 1]?.kind === 'word' && castCalls.has(toks[open - 1].upper) ? { kind: 'castType' } : { kind: 'none' }
  else if (parts.length) {
    site = { kind: 'member', qualifier: parts }
    if (!word.quoted && chain.parts.length > 0 && toks[chain.first]) qualifierStart = toks[chain.first].start
    if (inUnnest) preferArray = true
  }
  else if (place === 'afterFromTable') {
    const before = prevAtLevel(statement, chain.first, open)
    const from = fromPlace(statement, chain.first, open)
    site = { kind: 'afterFromTable', hasAlias: hasFromAlias(statement, before, open, chain.first), inJoin: from?.inJoin ?? false, ...from?.mergeUsing ? { mergeUsing: true } : {} }
  } else if (place === 'statementStart') site = { kind: 'statementStart' }
  else if (inUnnest) site = { kind: 'unnestArg' }
  else {
    const callee = open >= 0 && toks[open - 1]?.kind === 'word' ? toks[open - 1].upper : undefined
    const mayNeedCallContext = !!callee && (castCalls.has(callee) || callee === 'EXTRACT' || datePartArgIndex.has(callee))
    if (mayNeedCallContext && !hasUnclosedSquareBracket(statement, open, chain.first)) {
      const before = prevAtLevel(statement, chain.first, open)
      const call = googleSqlCallContext(text.slice(statement.startOffset, offset), offset - statement.startOffset)
      const callFn = call?.name.toUpperCase().replace(/^SAFE\./, '')
      if (callFn && castCalls.has(callFn) && before >= 0 && isPunct(toks[before], '<') && isWord(toks[prevAtLevel(statement, before, open)], 'ARRAY', 'RANGE')) {
        site = { kind: 'castType' }
      } else if (callFn === 'EXTRACT' && call?.argument === 0 && before < 0) {
        site = { kind: 'datePart', functionName: 'EXTRACT' }
      } else if (callFn && datePartArgIndex.get(callFn) === call?.argument && before >= 0 && isPunct(toks[before], ',')) {
        site = { kind: 'datePart', functionName: callFn }
      } else {
        site = { kind: 'expression' }
      }
    } else {
      const selectItemEnd = isSelectItemEnd(statement, chain.first, open, word.start)
      const columnName = selectItemEnd ? undefined : columnNamePlace(statement, chain.first, open)
      const keywords = selectItemEnd || columnName || parts.length ? undefined : keywordsAt(statement, chain.first, open)
      site = selectItemEnd ? { kind: 'expression', selectItemEnd: true } : columnName ? { kind: 'expression', columnName } : keywords ? { kind: 'keywords', keywords } : { kind: 'expression' }
    }
  }
  word = withAheadFlags(text, offset, word)
  const locals = site.kind === 'expression' || site.kind === 'unnestArg'
    ? [...scriptNames(statement.document, offset), ...outputNames(statement, open, chain.first)] : []
  return { site, scope, word, ...locals.length ? { localNames: locals } : {}, blocks: openBlocksAt(statement, word.start), ...qualifierStart !== undefined ? { qualifierStart } : {}, ...preferArray ? { preferArray } : {} }
}

/** Words that end an ORDER BY at their level, after which ASC and DESC no longer follow. */
const sortEnds = new Set(['LIMIT', 'OFFSET', 'UNION', 'EXCEPT', 'INTERSECT', 'ROWS', 'RANGE', 'SELECT', 'FROM', 'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW'])
/** What is open at `offset`, read from the statement's tokens before it (see OpenBlocks). */
function openBlocksAt(statement: Statement, offset: number): OpenBlocks {
  const { toks } = statement
  const cases: number[] = [], sorts: boolean[] = [false]
  let depth = 0
  for (let index = 0; index < toks.length && toks[index].start < offset; index++) {
    const token = toks[index]
    if (isPunct(token, '(')) { depth++; sorts.push(false); continue }
    if (isPunct(token, ')')) { if (depth > 0) { depth--; sorts.pop() } continue }
    // A name after a dot (`t.end`) is no keyword.
    if (token.kind !== 'word' || isPunct(toks[index - 1], '.')) continue
    if (token.upper === 'CASE') cases.push(depth)
    else if (token.upper === 'END') { if (cases.at(-1) === depth) cases.pop() }
    else if (token.upper === 'BY' && isWord(toks[index - 1], 'ORDER')) sorts[depth] = true
    // A word that starts a sort item (`ORDER BY offset`, `, rows`) is a column, not the clause's end.
    else if (sortEnds.has(token.upper) && !isWord(toks[index - 1], 'BY') && !isPunct(toks[index - 1], ',')) sorts[depth] = false
  }
  return { caseOpen: cases.at(-1) === depth, mergeOpen: depth === 0 && isWord(toks[0], 'MERGE'), sortsFollow: sorts[depth] }
}

/** The name chain at `offset` for hover: every part, the one under the caret, and whether it names a table. */
export function readGoogleSqlHover(text: string, offset: number, preScanned?: GoogleSqlDocumentScan): HoverRead | undefined {
  const statement = new Statement(text, offset, preScanned)
  const { toks } = statement
  if (statement.inside && statement.inside.kind !== 'quotedIdentifier') return
  const under = toks.findIndex(token => (token.kind === 'word' || token.kind === 'number' || token.kind === 'quotedIdentifier') && token.start <= offset && offset < token.end)
  if (under < 0) return
  // In an object site (`FROM my-proj.2024_sales.orders`), dashed and digit-starting segments after `.` join into parts; elsewhere `a-b` is a subtraction.
  const segBounds = (index: number): [number, number] => isPiece(toks[index]) ? segmentSpan(toks, index) : [index, index]
  const [uLo, uHi] = segBounds(under)
  if (toks[uLo].kind !== 'number' || (isPunct(toks[uLo - 1], '.') && toks[uLo - 1].end === toks[uLo].start)) {
    const segs: [number, number][] = [[uLo, uHi]]
    let left = uLo
    while (isPunct(toks[left - 1], '.') && (isPiece(toks[left - 2]) || toks[left - 2]?.kind === 'quotedIdentifier')) {
      const [sLo, sHi] = segBounds(left - 2)
      if (toks[sLo].kind === 'number' && !(isPunct(toks[sLo - 1], '.') && toks[sLo - 1].end === toks[sLo].start)) break
      segs.unshift([sLo, sHi])
      left = sLo
    }
    let right = uHi
    while (isPunct(toks[right + 1], '.') && (isPiece(toks[right + 2]) || toks[right + 2]?.kind === 'quotedIdentifier')) {
      const [sLo, sHi] = segBounds(right + 2)
      segs.push([sLo, sHi])
      right = sHi
    }
    const firstTok = segs[0][0]
    const objOpen = statement.parentAt(toks[firstTok].start)
    if (placeOf(statement, firstTok, objOpen) === 'object') {
      const parts: string[] = []
      let atIndex = 0
      for (const [sLo, sHi] of segs) {
        const isCurrent = sLo <= under && under <= sHi
        const own = sLo === sHi && toks[sLo].kind === 'quotedIdentifier' ? partsOf(toks[sLo]) : [text.slice(toks[sLo].start, toks[sHi].end)]
        if (isCurrent) {
          if (sLo === sHi && toks[sLo].kind === 'quotedIdentifier') {
            const inner = text.slice(toks[sLo].start + 1, offset)
            const rawBodyEnd = toks[sLo].open ? toks[sLo].end : toks[sLo].end - 1
            const rawBody = text.slice(toks[sLo].start + 1, rawBodyEnd)
            const firstSpace = toks[sLo].open ? rawBody.search(/\s/) : -1
            const body = firstSpace >= 0 ? rawBody.slice(0, firstSpace) : rawBody
            const fullDomain = domainProjectPrefix(body)
            const partIndex = fullDomain && inner.length <= fullDomain.length ? 0 : splitQuotedParts(inner).length - 1
            atIndex = parts.length + Math.min(own.length - 1, partIndex)
          } else atIndex = parts.length
        }
        for (const part of own) parts.push(part)
      }
      return { parts, at: atIndex, span: { start: toks[segs[0][0]].start, end: toks[segs.at(-1)![1]].end }, object: true, scope: scopeAt(statement, objOpen, offset) }
    }
  }
  if (!isName(toks[under])) return
  let first = under, last = under
  while (isPunct(toks[first - 1], '.') && isName(toks[first - 2])) first -= 2
  while (isPunct(toks[last + 1], '.') && isName(toks[last + 2])) last += 2
  const parts: string[] = []
  let index = 0
  for (let token = first; token <= last; token += 2) {
    const own = partsOf(toks[token])
    if (token === under) {
      if (toks[token].kind === 'quotedIdentifier') {
        // The part of a dotted quoted path the caret is on.
        const inner = text.slice(toks[token].start + 1, offset)
        const rawBodyEnd = toks[token].open ? toks[token].end : toks[token].end - 1
        const rawBody = text.slice(toks[token].start + 1, rawBodyEnd)
        const firstSpace = toks[token].open ? rawBody.search(/\s/) : -1
        const body = firstSpace >= 0 ? rawBody.slice(0, firstSpace) : rawBody
        const fullDomain = domainProjectPrefix(body)
        const partIndex = fullDomain && inner.length <= fullDomain.length ? 0 : splitQuotedParts(inner).length - 1
        index = parts.length + Math.min(own.length - 1, partIndex)
      } else index = parts.length
    }
    for (const part of own) parts.push(part)
  }
  const open = statement.parentAt(toks[first].start)
  const place = placeOf(statement, first, open)
  // A name followed by '(' is a call: a function, not a column.
  if (isPunct(toks[last + 1], '(') && index === parts.length - 1 && place !== 'object') {
    return { parts, at: index, span: { start: toks[first].start, end: toks[last].end }, object: false, call: true, scope: { sources: [], ctes: [] } }
  }
  return { parts, at: index, span: { start: toks[first].start, end: toks[last].end }, object: place === 'object', scope: scopeAt(statement, open, offset) }
}

/**
 * All object sources in the statement around `offset`, across every set-operation segment, CTE body, and nested subquery,
 * independent of whether `offset` sits inside a literal, comment or trailing token.
 */
export function readGoogleSqlStatementSources(text: string, offset: number, preScanned?: GoogleSqlDocumentScan): ScopeSource[] {
  const statement = new Statement(text, offset, preScanned)
  const reader = new BlockReader(statement)
  const blocks = [-1]
  for (let index = 0; index < statement.toks.length; index++) {
    if (isPunct(statement.toks[index], '(') && statement.isQuery(index)) blocks.push(index)
  }
  const emptyEnv: ReadonlyMap<string, CteScope> = new Map()
  const sources: ScopeSource[] = []
  for (const block of blocks) {
    const { runs, env } = reader.body(block, reader.cteParenEnv.get(block) ?? emptyEnv)
    for (const run of runs) {
      for (const source of reader.sources(run, env, undefined, true)) sources.push(source)
    }
  }
  return sources
}
