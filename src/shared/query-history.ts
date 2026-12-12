import { z } from 'zod'
import { maxScriptCharacters } from './files/session'
import { scanGoogleSql } from './googlesql/lexer'
import { lexSql } from './sql/lexer'

export type QueryHistoryDialect = 'sqlserver' | 'bigquery'
export type QueryHistoryStatus = 'succeeded' | 'failed' | 'cancelled'
export type QueryHistoryPersistenceMode = 'encrypted' | 'memory-only'
export type QueryHistoryPersistenceReason = 'no-keyring' | 'unknown-backend' | 'unavailable' | 'profile-refused'
export type QueryHistoryDateGroup = 'Today' | 'Yesterday' | 'This Week' | 'Older'

export const queryHistoryDialects = ['sqlserver', 'bigquery'] as const
export const queryHistoryStatuses = ['succeeded', 'failed', 'cancelled'] as const
export const queryHistoryPersistenceModes = ['encrypted', 'memory-only'] as const
export const queryHistoryPersistenceReasons = ['no-keyring', 'unknown-backend', 'unavailable', 'profile-refused'] as const

export const queryHistoryLimits = {
  /** Aligns with query.execute's maxScriptCharacters so executed queries are never truncated into broken SQL. */
  maxSqlChars: maxScriptCharacters,
  minEntries: 100,
  maxEntries: 5_000,
  defaultEntries: 1_000,
  minPayloadMiB: 16,
  maxPayloadMiB: 256,
  defaultPayloadMiB: 64,
  previewChars: 240,
  serverChars: 256,
  databaseChars: 1_024,
  environmentChars: 64,
  errorSummaryChars: 512,
  searchChars: 256,
  maxListLimit: 5_000,
  defaultPageSize: 200,
  /** Upper bound for gunzip on a single entry payload (1M UTF-16 chars <= 4 MiB UTF-8 + redaction expansion headroom). */
  maxDecompressedEntryBytes: 4 * 1024 * 1024 + 262_144,
  /** Upper bound for gunzip on the encrypted metadata index (5,000 entries with bounded metadata). */
  maxDecompressedIndexBytes: 16 * 1024 * 1024
} as const

/** Strict lower-case UUID regex preventing path traversal in entry file names. */
export const queryHistoryEntryIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const queryHistoryEntryIdSchema = z.string().regex(queryHistoryEntryIdPattern, 'Invalid query history entry id.')

export const queryHistoryDialectSchema = z.enum(queryHistoryDialects)
export const queryHistoryStatusSchema = z.enum(queryHistoryStatuses)

export const queryHistoryRecordSchema = z.object({
  sqlText: z.string().min(1).max(queryHistoryLimits.maxSqlChars, 'The SQL text exceeds the 1,000,000 character limit.'),
  dialect: queryHistoryDialectSchema,
  server: z.string().min(1).max(queryHistoryLimits.serverChars),
  database: z.string().max(queryHistoryLimits.databaseChars).optional(),
  environment: z.string().max(queryHistoryLimits.environmentChars).optional(),
  status: queryHistoryStatusSchema,
  durationMs: z.number().min(0).max(86_400_000 * 7),
  rowCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  bytesProcessed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  errorSummary: z.string().max(queryHistoryLimits.errorSummaryChars).optional(),
  executedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
}).strict()

export const queryHistoryListSchema = z.object({
  search: z.string().max(queryHistoryLimits.searchChars).optional(),
  dialect: queryHistoryDialectSchema.optional(),
  server: z.string().max(queryHistoryLimits.serverChars).optional(),
  environment: z.string().max(queryHistoryLimits.environmentChars).optional(),
  status: queryHistoryStatusSchema.optional(),
  pinnedOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(queryHistoryLimits.maxListLimit).optional(),
  offset: z.number().int().min(0).max(queryHistoryLimits.maxEntries).optional()
}).strict().optional()

export const queryHistoryGetSchema = z.object({
  entryId: queryHistoryEntryIdSchema
}).strict()

export const queryHistoryTogglePinSchema = z.object({
  entryId: queryHistoryEntryIdSchema,
  pinned: z.boolean().optional()
}).strict()

export const queryHistoryDeleteSchema = z.object({
  entryId: queryHistoryEntryIdSchema
}).strict()

export const queryHistoryClearSchema = z.object({
  keepPinned: z.boolean().optional()
}).strict().optional()

export interface QueryHistoryEntry {
  readonly id: string
  readonly executedAt: number
  readonly dialect: QueryHistoryDialect
  readonly server: string
  readonly database?: string
  readonly environment?: string
  readonly status: QueryHistoryStatus
  readonly durationMs: number
  readonly rowCount?: number
  readonly bytesProcessed?: number
  readonly errorSummary?: string
  readonly preview: string
  readonly charCount: number
  readonly payloadBytes: number
  readonly pinned: boolean
  readonly redacted: boolean
}

export interface QueryHistoryRecord extends QueryHistoryEntry {
  readonly sqlText: string
}

export type QueryHistoryRecordInput = z.infer<typeof queryHistoryRecordSchema>
export type QueryHistoryListParams = NonNullable<z.infer<typeof queryHistoryListSchema>>

export interface QueryHistoryStatusInfo {
  readonly persistenceMode: QueryHistoryPersistenceMode
  readonly persistenceReason?: QueryHistoryPersistenceReason
  readonly entryCount: number
  readonly pinnedCount: number
  readonly totalPayloadBytes: number
  readonly maxEntries: number
  readonly maxPayloadBytes: number
  /** True when pinned entries alone meet or exceed maxEntries or maxPayloadBytes, leaving no room for new unpinned entries. */
  readonly pinnedBudgetFull?: boolean
}

export interface QueryHistoryListResult {
  readonly entries: readonly QueryHistoryEntry[]
  readonly total: number
  readonly servers: readonly string[]
  readonly environments: readonly string[]
  readonly status: QueryHistoryStatusInfo
}

export const queryHistoryIndexEntrySchema = z.object({
  id: queryHistoryEntryIdSchema,
  executedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dialect: queryHistoryDialectSchema,
  server: z.string().min(1).max(queryHistoryLimits.serverChars),
  database: z.string().max(queryHistoryLimits.databaseChars).optional(),
  environment: z.string().max(queryHistoryLimits.environmentChars).optional(),
  status: queryHistoryStatusSchema,
  durationMs: z.number().min(0).max(86_400_000 * 7),
  rowCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  bytesProcessed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  errorSummary: z.string().max(queryHistoryLimits.errorSummaryChars).optional(),
  preview: z.string().max(queryHistoryLimits.previewChars),
  /** Redaction can expand a ~1M-char script slightly past maxSqlChars; bounded by maxDecompressedEntryBytes. */
  charCount: z.number().int().min(0).max(queryHistoryLimits.maxDecompressedEntryBytes),
  payloadBytes: z.number().int().min(0).max(queryHistoryLimits.maxDecompressedEntryBytes),
  pinned: z.boolean(),
  redacted: z.boolean()
}).strict()

export const queryHistoryIndexSchema = z.object({
  version: z.literal(1),
  entries: z.array(queryHistoryIndexEntrySchema).max(queryHistoryLimits.maxEntries)
}).strict()

export const redactedLiteral = "'***REDACTED***'"

interface ScanToken {
  readonly kind: 'word' | 'string' | 'hex' | 'variable' | 'ident' | 'punct' | 'other'
  readonly start: number
  readonly end: number
  readonly upper?: string
}

function normalizeIdentifier(raw: string): string {
  let inner = raw
  if (inner.startsWith('[') && inner.endsWith(']')) inner = inner.slice(1, -1).replaceAll(']]', ']')
  else if (inner.startsWith('"') && inner.endsWith('"')) inner = inner.slice(1, -1).replaceAll('""', '"')
  else if (inner.startsWith('`') && inner.endsWith('`')) inner = inner.slice(1, -1)
  else if (inner.startsWith('@')) inner = inner.slice(1)
  return inner.toUpperCase()
}

function scanSignificantTokens(sql: string, dialect: QueryHistoryDialect): ScanToken[] {
  const out: ScanToken[] = []
  if (dialect === 'bigquery') {
    for (const token of scanGoogleSql(sql)) {
      if (token.kind === 'whitespace' || token.kind === 'comment') continue
      const raw = sql.slice(token.start, token.end)
      if (token.kind === 'word') out.push({ kind: 'word', start: token.start, end: token.end, upper: raw.toUpperCase() })
      else if (token.kind === 'string') out.push({ kind: 'string', start: token.start, end: token.end })
      else if (token.kind === 'number' && /^0[xX][0-9a-fA-F]+$/.test(raw)) out.push({ kind: 'hex', start: token.start, end: token.end })
      else if (token.kind === 'parameter') out.push({ kind: 'variable', start: token.start, end: token.end, upper: normalizeIdentifier(raw) })
      else if (token.kind === 'quotedIdentifier') out.push({ kind: 'ident', start: token.start, end: token.end, upper: normalizeIdentifier(raw) })
      else if (token.kind === 'punctuation') out.push({ kind: 'punct', start: token.start, end: token.end })
      else out.push({ kind: 'other', start: token.start, end: token.end })
    }
    return out
  }
  for (const token of lexSql(sql)) {
    if (token.kind === 'space' || token.kind === 'newline' || token.kind === 'lineComment' || token.kind === 'blockComment') continue
    const raw = sql.slice(token.start, token.end)
    if (token.kind === 'word') out.push({ kind: 'word', start: token.start, end: token.end, upper: raw.toUpperCase() })
    else if (token.kind === 'string') out.push({ kind: 'string', start: token.start, end: token.end })
    else if (token.kind === 'number' && /^0[xX][0-9a-fA-F]+$/.test(raw)) out.push({ kind: 'hex', start: token.start, end: token.end })
    else if (token.kind === 'variable') out.push({ kind: 'variable', start: token.start, end: token.end, upper: normalizeIdentifier(raw) })
    else if (token.kind === 'bracketed' || token.kind === 'quoted') out.push({ kind: 'ident', start: token.start, end: token.end, upper: normalizeIdentifier(raw) })
    else if (token.kind === 'operator' || token.kind === 'semicolon' || token.kind === 'comma' || token.kind === 'open' || token.kind === 'close' || token.kind === 'dot') {
      out.push({ kind: 'punct', start: token.start, end: token.end })
    } else out.push({ kind: 'other', start: token.start, end: token.end })
  }
  return out
}

const directSecretKeywords = new Set([
  'PASSWORD',
  'OLD_PASSWORD',
  'PASSWD',
  'RMTPASSWORD',
  'MEDIAPASSWORD',
  'SECRET',
  'CLIENT_SECRET',
  'ACCESS_KEY',
  'PRIVATE_KEY',
  'PASS_PHRASE',
  'PASSPHRASE',
  'KEY_SOURCE',
  'IDENTITY_VALUE',
  'API_KEY',
  'AUTH_TOKEN',
  'ACCESS_TOKEN'
])

/** Built-in SQL Server password/passphrase functions whose 1st argument carries a secret literal. */
const secretFirstArgFunctions = new Set([
  'ENCRYPTBYPASSPHRASE',
  'DECRYPTBYPASSPHRASE',
  'PWDENCRYPT',
  'PWDCOMPARE'
])

/** Legacy SQL Server credential stored procedures: positional indices (0-based) and named parameter names that hold secrets. */
const credentialProcs: Readonly<Record<string, { readonly positional: readonly number[]; readonly named: ReadonlySet<string> }>> = {
  SP_PASSWORD: { positional: [0, 1], named: new Set(['OLD', 'NEW']) },
  SP_ADDLOGIN: { positional: [1], named: new Set(['PASSWD']) },
  SP_ADDLINKEDSRVLOGIN: { positional: [4], named: new Set(['RMTPASSWORD']) }
}

function isPunct(sql: string, token: ScanToken | undefined, ch: string): boolean {
  return !!token && token.kind === 'punct' && sql.slice(token.start, token.end) === ch
}

function isNameToken(token: ScanToken | undefined): token is ScanToken & { readonly upper: string } {
  return !!token && (token.kind === 'word' || token.kind === 'ident' || token.kind === 'variable') && token.upper !== undefined
}

function isSecretValueToken(token: ScanToken | undefined): boolean {
  return !!token && (token.kind === 'string' || token.kind === 'hex')
}

function isStmtBoundary(sql: string, token: ScanToken | undefined): boolean {
  if (!token) return true
  if (isPunct(sql, token, ';')) return true
  return token.kind === 'word' && token.upper === 'GO'
}

function unwrapStringLiteral(literal: string): { readonly open: string; readonly body: string; readonly close: string } | undefined {
  let prefixLen = 0
  if (literal.length >= 2) {
    const first = literal[0]!
    if ((first === 'N' || first === 'n' || first === 'R' || first === 'r' || first === 'B' || first === 'b')
      && (literal[1] === '\'' || literal[1] === '"')) {
      prefixLen = 1
    }
  }
  const rest = literal.slice(prefixLen)
  if (rest.length >= 6) {
    const q3 = rest.slice(0, 3)
    if ((q3 === '\'\'\'' || q3 === '"""') && rest.endsWith(q3)) {
      return { open: literal.slice(0, prefixLen + 3), body: rest.slice(3, -3), close: q3 }
    }
  }
  if (rest.length >= 2) {
    const q1 = rest[0]!
    if ((q1 === '\'' || q1 === '"') && rest.endsWith(q1)) {
      return { open: literal.slice(0, prefixLen + 1), body: rest.slice(1, -1), close: q1 }
    }
  }
  return undefined
}

function scanConnectionValueEnd(body: string, start: number, singleQuotedTsql: boolean): number {
  const len = body.length
  if (start >= len) return start
  const ch = body[start]!
  if (ch === '{') {
    let i = start + 1
    while (i < len) {
      if (body[i] === '}') {
        if (body[i + 1] === '}') { i += 2; continue }
        i++
        while (i < len && body[i] !== ';') i++
        return i
      }
      i++
    }
    return len
  }
  if (ch === '"') {
    let i = start + 1
    while (i < len) {
      if (body[i] === '\\' && i + 1 < len) { i += 2; continue }
      if (body[i] === '"') {
        if (body[i + 1] === '"') { i += 2; continue }
        i++
        while (i < len && body[i] !== ';') i++
        return i
      }
      i++
    }
    let fallback = start
    while (fallback < len && body[fallback] !== ';') fallback++
    return fallback
  }
  if (singleQuotedTsql && ch === '\'' && body[start + 1] === '\'') {
    let i = start + 2
    while (i < len) {
      if (body[i] === '\'' && body[i + 1] === '\'') {
        if (body[i + 2] === '\'' && body[i + 3] === '\'') { i += 4; continue }
        i += 2
        while (i < len && body[i] !== ';') i++
        return i
      }
      i++
    }
    let fallback = start
    while (fallback < len && body[fallback] !== ';') fallback++
    return fallback
  }
  if (!singleQuotedTsql && ch === '\'') {
    let i = start + 1
    while (i < len) {
      if (body[i] === '\\' && i + 1 < len) { i += 2; continue }
      if (body[i] === '\'') {
        if (body[i + 1] === '\'') { i += 2; continue }
        i++
        while (i < len && body[i] !== ';') i++
        return i
      }
      i++
    }
    let fallback = start
    while (fallback < len && body[fallback] !== ';') fallback++
    return fallback
  }
  let i = start
  while (i < len && body[i] !== ';') i++
  return i
}

/** Linear-time O(n) connection-string scanner that redacts `Password=` / `Pwd=` values without ReDoS-prone regexes. */
function scrubConnectionStringBody(body: string, singleQuotedTsql: boolean): { readonly text: string; readonly changed: boolean } {
  const len = body.length
  let pos = 0
  let changed = false
  const parts: string[] = []
  while (pos < len) {
    const segStart = pos
    while (pos < len && body[pos] !== '=' && body[pos] !== ';') pos++
    if (pos >= len || body[pos] === ';') {
      if (pos < len && body[pos] === ';') pos++
      parts.push(body.slice(segStart, pos))
      continue
    }
    const key = body.slice(segStart, pos).trim().toUpperCase()
    pos++ // skip '='
    while (pos < len && (body[pos] === ' ' || body[pos] === '\t')) pos++
    const valStart = pos
    const valEnd = scanConnectionValueEnd(body, valStart, singleQuotedTsql)
    if ((key === 'PASSWORD' || key === 'PWD') && valEnd > valStart) {
      parts.push(body.slice(segStart, valStart))
      parts.push('***REDACTED***')
      changed = true
    } else {
      parts.push(body.slice(segStart, valEnd))
    }
    pos = valEnd
    if (pos < len && body[pos] === ';') {
      parts.push(';')
      pos++
    }
  }
  return { text: changed ? parts.join('') : body, changed }
}

/** Scrubs `Password=...` / `Pwd=...` segments inside a connection-string literal without touching surrounding keys. */
function scrubConnectionStringLiteral(literal: string): string | undefined {
  const unwrapped = unwrapStringLiteral(literal)
  const target = unwrapped ? unwrapped.body : literal
  const singleQuotedTsql = unwrapped ? unwrapped.close.startsWith('\'') : true
  const { text, changed } = scrubConnectionStringBody(target, singleQuotedTsql)
  if (!changed) return undefined
  return unwrapped ? `${unwrapped.open}${text}${unwrapped.close}` : text
}

/**
 * Scans SQL text with a dialect-aware lexer (ignoring comments and non-credential strings) and redacts string/hex literals
 * carrying credentials, encryption passphrases, stored-proc secret args, passphrase functions, and connection-string
 * passwords to `'***REDACTED***'`.
 */
export function redactCredentialDdl(sql: string, dialect: QueryHistoryDialect = 'sqlserver'): { readonly sqlText: string; readonly redacted: boolean } {
  if (!sql) return { sqlText: sql, redacted: false }
  const tokens = scanSignificantTokens(sql, dialect)
  if (!tokens.length) return { sqlText: sql, redacted: false }

  const replacements = new Map<number, { readonly start: number; readonly end: number; readonly replacement: string }>()
  const markReplace = (token: ScanToken, replacement: string = redactedLiteral) => {
    if (!replacements.has(token.start)) {
      replacements.set(token.start, { start: token.start, end: token.end, replacement })
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const next = tokens[i + 1]
    const next2 = tokens[i + 2]

    // 1. Direct credential keyword or @variable / [bracketed] identifier followed by '=' <string|hex> or <string|hex>
    if (isNameToken(tok) && directSecretKeywords.has(tok.upper)) {
      if (isPunct(sql, next, '=') && isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
      // For bare words (e.g. `PASSWORD '...'`, `MEDIAPASSWORD '...'`) or `@var '...'`
      if (tok.kind === 'word' && isSecretValueToken(next)) {
        markReplace(next!)
        continue
      }
    }

    // 2. IDENTIFIED BY '<secret>' or IDENTIFIED BY PASSWORD [=] '<secret>'
    if (tok.kind === 'word' && tok.upper === 'IDENTIFIED' && next?.kind === 'word' && next.upper === 'BY') {
      if (isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
      if (next2?.kind === 'word' && next2.upper === 'PASSWORD') {
        const next3 = tokens[i + 3]
        const next4 = tokens[i + 4]
        if (isSecretValueToken(next3)) markReplace(next3!)
        else if (isPunct(sql, next3, '=') && isSecretValueToken(next4)) markReplace(next4!)
        continue
      }
    }

    // 3. ENCRYPTION BY / DECRYPTION BY <string|hex> (PASSWORD = ... already handled in rule 1)
    if (tok.kind === 'word' && (tok.upper === 'ENCRYPTION' || tok.upper === 'DECRYPTION') && next?.kind === 'word' && next.upper === 'BY') {
      if (isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
    }

    // 4. ENCRYPTBYPASSPHRASE / DECRYPTBYPASSPHRASE / PWDENCRYPT / PWDCOMPARE (redact 1st arg string/hex literal)
    if (isNameToken(tok) && secretFirstArgFunctions.has(tok.upper) && isPunct(sql, next, '(')) {
      if (isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
    }

    // 5. OPENROWSET / OPENDATASOURCE connection string literals, plus @provstr = '...'
    if (isNameToken(tok) && (tok.upper === 'OPENROWSET' || tok.upper === 'OPENDATASOURCE') && isPunct(sql, next, '(')) {
      let depth = 1
      for (let j = i + 2; j < tokens.length && depth > 0; j++) {
        const inner = tokens[j]!
        if (isPunct(sql, inner, '(')) { depth++; continue }
        if (isPunct(sql, inner, ')')) { depth--; continue }
        if (inner.kind === 'string') {
          const scrubbed = scrubConnectionStringLiteral(sql.slice(inner.start, inner.end))
          if (scrubbed !== undefined) markReplace(inner, scrubbed)
        }
      }
      continue
    }
    if (isNameToken(tok) && tok.upper === 'PROVSTR' && isPunct(sql, next, '=') && next2?.kind === 'string') {
      const scrubbed = scrubConnectionStringLiteral(sql.slice(next2.start, next2.end))
      if (scrubbed !== undefined) markReplace(next2, scrubbed)
      continue
    }

    // 6. Legacy credential stored procedures: sp_password, sp_addlogin, sp_addlinkedsrvlogin (both named & positional args)
    if (isNameToken(tok) && Object.hasOwn(credentialProcs, tok.upper)) {
      const spec = credentialProcs[tok.upper]!
      let posIndex = 0
      let namedSeen = false
      let j = i + 1
      while (j < tokens.length && !isStmtBoundary(sql, tokens[j])) {
        // Parse one argument up to ',' or statement end
        const argStart = j
        let parenDepth = 0
        while (j < tokens.length && !isStmtBoundary(sql, tokens[j])) {
          const cur = tokens[j]!
          if (isPunct(sql, cur, '(')) parenDepth++
          else if (isPunct(sql, cur, ')')) parenDepth = Math.max(0, parenDepth - 1)
          else if (parenDepth === 0 && isPunct(sql, cur, ',')) break
          j++
        }
        const argTokens = tokens.slice(argStart, j)
        if (argTokens.length >= 3 && argTokens[0]!.kind === 'variable' && isPunct(sql, argTokens[1], '=')) {
          namedSeen = true
          const paramName = argTokens[0]!.upper!
          const valTok = argTokens[2]!
          if (spec.named.has(paramName) && isSecretValueToken(valTok)) {
            markReplace(valTok)
          }
        } else if (!namedSeen && argTokens.length >= 1) {
          if (spec.positional.includes(posIndex) && isSecretValueToken(argTokens[0])) {
            markReplace(argTokens[0]!)
          }
        }
        posIndex++
        if (j < tokens.length && isPunct(sql, tokens[j], ',')) j++
      }
    }
  }

  if (!replacements.size) return { sqlText: sql, redacted: false }
  const spans = [...replacements.values()].sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    out += sql.slice(cursor, span.start) + span.replacement
    cursor = span.end
  }
  out += sql.slice(cursor)
  return { sqlText: out, redacted: true }
}

/** Builds a compact single-line preview snippet strictly from already-redacted SQL text. */
export function buildSqlPreview(redactedSql: string, maxChars: number = queryHistoryLimits.previewChars): string {
  const collapsed = redactedSql.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

/** Classifies a UTC timestamp into Today, Yesterday, This Week, or Older relative to `nowMs`. */
export function dateGroupFor(executedAt: number, nowMs: number = Date.now()): QueryHistoryDateGroup {
  const now = new Date(nowMs)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dayMs = 86_400_000
  if (executedAt >= startOfToday) return 'Today'
  if (executedAt >= startOfToday - dayMs) return 'Yesterday'
  if (executedAt >= startOfToday - 6 * dayMs) return 'This Week'
  return 'Older'
}

export interface QueryHistoryGroup {
  readonly label: QueryHistoryDateGroup
  readonly entries: readonly QueryHistoryEntry[]
}

const groupOrder: readonly QueryHistoryDateGroup[] = ['Today', 'Yesterday', 'This Week', 'Older']

export function groupHistoryEntries(entries: readonly QueryHistoryEntry[], nowMs: number = Date.now()): readonly QueryHistoryGroup[] {
  const buckets = new Map<QueryHistoryDateGroup, QueryHistoryEntry[]>()
  for (const entry of entries) {
    const group = dateGroupFor(entry.executedAt, nowMs)
    const list = buckets.get(group)
    if (list) list.push(entry)
    else buckets.set(group, [entry])
  }
  const result: QueryHistoryGroup[] = []
  for (const label of groupOrder) {
    const list = buckets.get(label)
    if (list?.length) result.push({ label, entries: list })
  }
  return result
}
