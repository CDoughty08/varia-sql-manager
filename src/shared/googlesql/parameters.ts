import { scanGoogleSql, type GoogleSqlToken } from './lexer'

export type GoogleSqlParameterMode = 'none' | 'named' | 'positional' | 'mixed'

export interface GoogleSqlParameterSpan {
  readonly start: number
  readonly end: number
}

export interface ExtractedNamedParameter {
  readonly kind: 'named'
  /** Canonical name without leading `@` (first occurrence casing). */
  readonly name: string
  /** Lowercased lookup key (GoogleSQL parameter names are case-insensitive). */
  readonly key: string
  readonly spans: readonly GoogleSqlParameterSpan[]
}

export interface ExtractedPositionalParameter {
  readonly kind: 'positional'
  /** Zero-based positional index in the query. */
  readonly index: number
  /** Display label (`?1`, `?2`, ...). */
  readonly label: string
  readonly span: GoogleSqlParameterSpan
}

export interface ExtractedGoogleSqlParameters {
  readonly mode: GoogleSqlParameterMode
  readonly named: readonly ExtractedNamedParameter[]
  readonly positional: readonly ExtractedPositionalParameter[]
  /** Script variable names declared via `DECLARE` (lowercased, without leading `@`). */
  readonly declaredVariables: readonly string[]
  /** Present when `mode === 'mixed'` (GoogleSQL disallows mixing `@named` and `?` parameters). */
  readonly error?: string
}

export const MIXED_PARAMETER_MODE_ERROR =
  'GoogleSQL does not allow mixing named (@param) and positional (?) query parameters in the same query. Use either named or positional parameters.'

interface SignificantToken {
  readonly token: GoogleSqlToken
  readonly rawIndex: number
  readonly text: string
  readonly upper: string
}

const STATEMENT_START_WORDS = new Set(['BEGIN', 'THEN', 'ELSE', 'DO', 'LOOP', 'REPEAT'])
const DECLARE_NON_VAR_WORDS = new Set(['ELSE', 'END', 'WHEN', 'THEN', 'FROM', 'WHERE', 'SELECT', 'AND', 'OR'])

function isStatementStart(sig: readonly SignificantToken[], index: number): boolean {
  if (index === 0) return true
  const prev = sig[index - 1]
  if (prev.token.kind === 'punctuation' && prev.text === ';') return true
  if (prev.token.kind === 'word' && STATEMENT_START_WORDS.has(prev.upper)) return true
  return false
}

/**
 * Extracts undeclared BigQuery query parameters from GoogleSQL text using `scanGoogleSql`:
 * - Detects `@named_param` (case-insensitively deduplicated, preserving first-occurrence order)
 * - Detects positional `?` parameters
 * - Strictly ignores `@@system_var`, script `DECLARE`d variables, string/comment/backtick contents,
 *   and legacy table snapshot decorators (`table@timestamp`, `table@-3600000`, `table@snap`, `` `p.d.t`@snap ``)
 * - Explicitly flags mixed `NAMED` + `POSITIONAL` mode (`mode: 'mixed'`) with an error message.
 */
export function extractGoogleSqlParameters(sql: string): ExtractedGoogleSqlParameters {
  if (!sql) {
    return { mode: 'none', named: [], positional: [], declaredVariables: [] }
  }
  const rawTokens = scanGoogleSql(sql)
  const sig: SignificantToken[] = []
  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i]
    if (token.kind === 'whitespace' || token.kind === 'comment') continue
    const text = sql.slice(token.start, token.end)
    sig.push({ token, rawIndex: i, text, upper: token.kind === 'word' ? text.toUpperCase() : '' })
  }

  // Pass 1: Collect script variables declared via statement-initial `DECLARE var1 [, var2, ...] [type] [DEFAULT expr]`.
  const declared = new Set<string>()
  for (let i = 0; i < sig.length; i++) {
    const cur = sig[i]
    if (cur.token.kind !== 'word' || cur.upper !== 'DECLARE') continue
    if (!isStatementStart(sig, i)) continue
    let j = i + 1
    while (j < sig.length) {
      const nameTok = sig[j]
      if (nameTok.token.kind === 'word') {
        if (DECLARE_NON_VAR_WORDS.has(nameTok.upper)) break
        declared.add(nameTok.text.toLowerCase())
      } else if (nameTok.token.kind === 'parameter') {
        // Also tolerate T-SQL-style `DECLARE @x` so it is never flagged as an unbound query parameter.
        declared.add(nameTok.text.slice(1).toLowerCase())
      } else {
        break
      }
      j++
      if (j < sig.length && sig[j].token.kind === 'punctuation' && sig[j].text === ',') {
        j++
        continue
      }
      break
    }
  }

  // Pass 2: Extract undeclared `@named_param` and positional `?` parameters.
  const namedByKey = new Map<string, { name: string; key: string; spans: GoogleSqlParameterSpan[] }>()
  const namedOrder: string[] = []
  const positional: ExtractedPositionalParameter[] = []

  for (let i = 0; i < sig.length; i++) {
    const cur = sig[i]
    const { token, rawIndex } = cur

    if (token.kind === 'parameter') {
      // Ignore legacy table decorators immediately attached to a table/identifier/number with zero whitespace
      // (e.g. `my_table@snapshot_name`, `` `proj.ds.tbl`@yesterday ``, `t1@snap`).
      // Numeric/relative decorators (`table@1700000000000`, `table@-3600000`) already lex `@` as punctuation.
      const prevRaw = rawIndex > 0 ? rawTokens[rawIndex - 1] : undefined
      if (prevRaw && prevRaw.end === token.start
        && (prevRaw.kind === 'word' || prevRaw.kind === 'quotedIdentifier' || prevRaw.kind === 'number')) {
        continue
      }
      const name = cur.text.slice(1)
      if (!name) continue
      const key = name.toLowerCase()
      if (declared.has(key)) continue
      const existing = namedByKey.get(key)
      if (existing) {
        existing.spans.push({ start: token.start, end: token.end })
      } else {
        namedByKey.set(key, { name, key, spans: [{ start: token.start, end: token.end }] })
        namedOrder.push(key)
      }
      continue
    }

    if (token.kind === 'punctuation' && cur.text === '?') {
      const index = positional.length
      positional.push({
        kind: 'positional',
        index,
        label: `?${index + 1}`,
        span: { start: token.start, end: token.end }
      })
    }
  }

  const named: ExtractedNamedParameter[] = namedOrder.map(key => {
    const entry = namedByKey.get(key)!
    return { kind: 'named', name: entry.name, key: entry.key, spans: entry.spans }
  })

  const declaredVariables = [...declared]
  if (named.length > 0 && positional.length > 0) {
    return { mode: 'mixed', named, positional, declaredVariables, error: MIXED_PARAMETER_MODE_ERROR }
  }
  if (named.length > 0) {
    return { mode: 'named', named, positional: [], declaredVariables }
  }
  if (positional.length > 0) {
    return { mode: 'positional', named: [], positional, declaredVariables }
  }
  return { mode: 'none', named: [], positional: [], declaredVariables }
}
