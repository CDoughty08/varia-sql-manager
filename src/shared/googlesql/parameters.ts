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
  /** An unquoted @ was skipped as a possible decorator. Exact hint proofs must not assume a parameter-free read. */
  readonly unresolvedAtSign?: true
  /** Present when `mode === 'mixed'` (GoogleSQL disallows mixing `@named` and `?` parameters). */
  readonly error?: string
}

export const MIXED_PARAMETER_MODE_ERROR =
  'GoogleSQL does not allow mixing named (@param) and positional (?) query parameters in the same query. Use either named or positional parameters.'

interface SignificantToken {
  readonly token: GoogleSqlToken
  readonly rawIndex: number
  readonly text: string
}

/**
 * Extracts BigQuery query parameters from GoogleSQL text using `scanGoogleSql`:
 * - Detects `@named_param` (case-insensitively deduplicated, preserving first-occurrence order; GoogleSQL script
 *   `DECLARE` variables are referenced bare without `@`, so `@x` is always a query parameter even when `DECLARE x` exists)
 * - Detects positional `?` parameters
 * - Strictly ignores `@@system_var`, string/comment/backtick contents,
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
    sig.push({ token, rawIndex: i, text })
  }

  // Extract `@named_param` and positional `?` parameters (`@@system_var` is already lexed separately from `parameter`).
  const namedByKey = new Map<string, { name: string; key: string; spans: GoogleSqlParameterSpan[] }>()
  const namedOrder: string[] = []
  const positional: ExtractedPositionalParameter[] = []
  let unresolvedAtSign = false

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
        unresolvedAtSign = true
        continue
      }
      const name = cur.text.slice(1)
      if (!name) continue
      const key = name.toLowerCase()
      const existing = namedByKey.get(key)
      if (existing) {
        existing.spans.push({ start: token.start, end: token.end })
      } else {
        namedByKey.set(key, { name, key, spans: [{ start: token.start, end: token.end }] })
        namedOrder.push(key)
      }
      continue
    }

    if (token.kind === 'punctuation' && cur.text === '@') unresolvedAtSign = true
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

  const result = { named, positional, declaredVariables: [], ...unresolvedAtSign && { unresolvedAtSign: true as const } }
  if (named.length && positional.length) return { ...result, mode: 'mixed', error: MIXED_PARAMETER_MODE_ERROR }
  return { ...result, mode: named.length ? 'named' : positional.length ? 'positional' : 'none' }
}
