import { z } from 'zod'
import { connectionPrincipalSchema } from './connections'
import { maxScriptCharacters } from './files/session'
import { scanGoogleSql } from './googlesql/lexer'
import { lexSql } from './sql/lexer'

export type QueryHistoryDialect = 'sqlserver' | 'bigquery'
export type QueryHistoryStatus = 'succeeded' | 'failed' | 'cancelled' | 'detached'
export type QueryHistoryPersistenceMode = 'encrypted' | 'memory-only'
export type QueryHistoryPersistenceReason = 'no-keyring' | 'unknown-backend' | 'unavailable' | 'profile-refused'
export type QueryHistoryDateGroup = 'Today' | 'Yesterday' | 'This Week' | 'Older'

export const queryHistoryDialects = ['sqlserver', 'bigquery'] as const
export const queryHistoryStatuses = ['succeeded', 'failed', 'cancelled', 'detached'] as const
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

/** A durable target and its verified destination. Never include credentials, connection options or a live handle. */
export const queryHistoryTargetSchema = z.object({
  id: z.uuid(), endpoint: z.string().min(1).max(queryHistoryLimits.serverChars), principal: connectionPrincipalSchema
}).strict()

export const queryHistoryRecordSchema = z.object({
  sqlText: z.string().min(1).max(queryHistoryLimits.maxSqlChars, 'The SQL text exceeds the 1,000,000 character limit.'),
  dialect: queryHistoryDialectSchema,
  server: z.string().min(1).max(queryHistoryLimits.serverChars),
  target: queryHistoryTargetSchema.optional(),
  database: z.string().max(queryHistoryLimits.databaseChars).optional(),
  finalDatabase: z.string().max(queryHistoryLimits.databaseChars).optional(),
  environment: z.string().max(queryHistoryLimits.environmentChars).optional(),
  status: queryHistoryStatusSchema,
  durationMs: z.number().min(0).max(86_400_000 * 7),
  rowCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  bytesProcessed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  errorSummary: z.string().max(queryHistoryLimits.errorSummaryChars).optional(),
  executedAt: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
}).strict()

export const queryHistoryListSchema = z.object({
  entryId: queryHistoryEntryIdSchema.optional(),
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

export interface QueryHistoryClearResult {
  readonly deleted: number
  /** Only Keep Pinned needs to distinguish the removed entries from those still available. */
  readonly deletedIds?: readonly string[]
}

export interface QueryHistoryEntry {
  readonly id: string
  readonly executedAt: number
  readonly dialect: QueryHistoryDialect
  readonly server: string
  readonly target?: z.infer<typeof queryHistoryTargetSchema>
  /** Initial database or dataset used when reopening. Older entries have only the reported database. */
  readonly database?: string
  /** SQL Server reported a different database after execution. */
  readonly finalDatabase?: string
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
  target: queryHistoryTargetSchema.optional(),
  database: z.string().max(queryHistoryLimits.databaseChars).optional(),
  finalDatabase: z.string().max(queryHistoryLimits.databaseChars).optional(),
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
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  entries: z.array(queryHistoryIndexEntrySchema).max(queryHistoryLimits.maxEntries)
}).strict()

export const redactedLiteral = "'***REDACTED***'"

interface ScanToken {
  readonly kind: 'word' | 'string' | 'hex' | 'variable' | 'ident' | 'punct' | 'other'
  readonly start: number
  readonly end: number
  readonly line: number
  readonly upper?: string
}

const CH_LPAREN = 40  // '('
const CH_RPAREN = 41  // ')'
const CH_COMMA = 44   // ','
const CH_SEMI = 59    // ';'
const CH_EQ = 61      // '='
const CH_LF = 10      // '\n'
const maxNestedRedactionDepth = 3

function countNewlines(text: string, start: number, end: number): number {
  let count = 0
  for (let idx = start; idx < end; idx++) {
    if (text.charCodeAt(idx) === CH_LF) count++
  }
  return count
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
  let line = 0
  if (dialect === 'bigquery') {
    for (const token of scanGoogleSql(sql)) {
      if (token.kind === 'whitespace' || token.kind === 'comment') {
        line += countNewlines(sql, token.start, token.end)
        continue
      }
      const tokenLine = line
      const raw = sql.slice(token.start, token.end)
      if (token.kind === 'word') out.push({ kind: 'word', start: token.start, end: token.end, line: tokenLine, upper: raw.toUpperCase() })
      else if (token.kind === 'string') {
        out.push({ kind: 'string', start: token.start, end: token.end, line: tokenLine })
        line += countNewlines(sql, token.start, token.end)
      }
      else if (token.kind === 'number' && /^0[xX][0-9a-fA-F]+$/.test(raw)) out.push({ kind: 'hex', start: token.start, end: token.end, line: tokenLine })
      else if (token.kind === 'parameter') out.push({ kind: 'variable', start: token.start, end: token.end, line: tokenLine, upper: normalizeIdentifier(raw) })
      else if (token.kind === 'quotedIdentifier') out.push({ kind: 'ident', start: token.start, end: token.end, line: tokenLine, upper: normalizeIdentifier(raw) })
      else if (token.kind === 'punctuation') out.push({ kind: 'punct', start: token.start, end: token.end, line: tokenLine })
      else out.push({ kind: 'other', start: token.start, end: token.end, line: tokenLine })
    }
    return out
  }
  for (const token of lexSql(sql)) {
    if (token.kind === 'space' || token.kind === 'lineComment') continue
    if (token.kind === 'newline') { line++; continue }
    if (token.kind === 'blockComment') { line += countNewlines(sql, token.start, token.end); continue }
    const tokenLine = line
    const raw = sql.slice(token.start, token.end)
    if (token.kind === 'word') out.push({ kind: 'word', start: token.start, end: token.end, line: tokenLine, upper: raw.toUpperCase() })
    else if (token.kind === 'string') {
      out.push({ kind: 'string', start: token.start, end: token.end, line: tokenLine })
      line += countNewlines(sql, token.start, token.end)
    }
    else if (token.kind === 'number' && /^0[xX][0-9a-fA-F]+$/.test(raw)) out.push({ kind: 'hex', start: token.start, end: token.end, line: tokenLine })
    else if (token.kind === 'variable') out.push({ kind: 'variable', start: token.start, end: token.end, line: tokenLine, upper: normalizeIdentifier(raw) })
    else if (token.kind === 'bracketed' || token.kind === 'quoted') out.push({ kind: 'ident', start: token.start, end: token.end, line: tokenLine, upper: normalizeIdentifier(raw) })
    else if (token.kind === 'operator' || token.kind === 'semicolon' || token.kind === 'comma' || token.kind === 'open' || token.kind === 'close' || token.kind === 'dot') {
      out.push({ kind: 'punct', start: token.start, end: token.end, line: tokenLine })
    } else out.push({ kind: 'other', start: token.start, end: token.end, line: tokenLine })
  }
  return out
}

const directSecretKeywords = new Set([
  'PASSWORD',
  'OLD_PASSWORD',
  'PASSWD',
  'NEWPWD',
  'OLDPWD',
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

/** Keywords/parameters whose string literal holds a key=value connection string. */
const connectionStringKeywords = new Set([
  'PROVSTR',
  'CONNECTION_OPTIONS',
  'CONNECTION_STRING',
  'CONNECTIONSTRING',
  'CONNSTR',
  'LOCATION_OPTIONS'
])

/** Connection-string keys whose values carry credentials. */
const connectionStringSecretKeys = new Set([
  'PASSWORD',
  'PWD',
  'PASSWD',
  'SECRET',
  'ACCOUNTKEY',
  'SHAREDACCESSKEY'
])

/** Built-in SQL Server password/passphrase functions whose 1st argument carries a secret literal. */
const secretFirstArgFunctions = new Set([
  'ENCRYPTBYPASSPHRASE',
  'DECRYPTBYPASSPHRASE',
  'PWDENCRYPT',
  'PWDCOMPARE'
])

/** Keywords that start a new SQL statement so unterminated EXEC calls stop cleanly in O(1). */
const statementStartKeywords = new Set([
  'SELECT', 'EXEC', 'EXECUTE', 'DECLARE', 'SET', 'CREATE', 'ALTER', 'DROP',
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'IF', 'ELSE', 'WHILE',
  'BEGIN', 'END', 'RETURN', 'PRINT', 'RAISERROR', 'THROW', 'TRY', 'CATCH',
  'USE', 'GO', 'GRANT', 'REVOKE', 'DENY', 'BACKUP', 'RESTORE', 'OPEN',
  'CLOSE', 'COMMIT', 'ROLLBACK', 'WAITFOR', 'WITH', 'DBCC', 'SHUTDOWN', 'KILL'
])

/** Legacy SQL Server credential stored procedures: positional indices (0-based), max positional index, and named parameter names that hold secrets. */
const credentialProcs: Readonly<Record<string, { readonly positional: readonly number[]; readonly maxPositional: number; readonly named: ReadonlySet<string> }>> = {
  SP_PASSWORD: { positional: [0, 1], maxPositional: 1, named: new Set(['OLD', 'NEW']) },
  SP_ADDLOGIN: { positional: [1], maxPositional: 1, named: new Set(['PASSWD']) },
  SP_ADDLINKEDSRVLOGIN: { positional: [4], maxPositional: 4, named: new Set(['RMTPASSWORD']) },
  SP_SETAPPROLE: { positional: [1], maxPositional: 1, named: new Set(['PASSWORD']) },
  SP_ADDAPPROLE: { positional: [1], maxPositional: 1, named: new Set(['PASSWORD']) },
  SP_APPROLEPASSWORD: { positional: [1], maxPositional: 1, named: new Set(['NEWPWD', 'PASSWORD', 'OLDPWD']) },
  SP_CHANGE_USERS_LOGIN: { positional: [3], maxPositional: 3, named: new Set(['PASSWORD']) }
}

const maxScannedProcArgs = 16

function isPunctCode(sql: string, token: ScanToken | undefined, code: number): boolean {
  return !!token && token.kind === 'punct' && token.end - token.start === 1 && sql.charCodeAt(token.start) === code
}

function isNameToken(token: ScanToken | undefined): token is ScanToken & { readonly upper: string } {
  return !!token && (token.kind === 'word' || token.kind === 'ident' || token.kind === 'variable') && token.upper !== undefined
}

function isSecretValueToken(token: ScanToken | undefined): boolean {
  return !!token && (token.kind === 'string' || token.kind === 'hex')
}

function isStmtBoundary(sql: string, token: ScanToken | undefined): boolean {
  if (!token) return true
  if (isPunctCode(sql, token, CH_SEMI)) return true
  return token.kind === 'word' && token.upper === 'GO'
}

function isStmtStartWord(token: ScanToken | undefined): boolean {
  return !!token && token.kind === 'word' && token.upper !== undefined && statementStartKeywords.has(token.upper)
}

function unwrapStringLiteral(literal: string): { readonly open: string; readonly body: string; readonly close: string; readonly isRaw: boolean } | undefined {
  let prefixLen = 0
  let isRaw = false
  if (literal.length >= 3) {
    const p2 = literal.slice(0, 2).toLowerCase()
    if ((p2 === 'rb' || p2 === 'br') && (literal[2] === '\'' || literal[2] === '"')) {
      prefixLen = 2
      isRaw = true
    }
  }
  if (prefixLen === 0 && literal.length >= 2) {
    const first = literal[0]!
    if ((first === 'N' || first === 'n' || first === 'R' || first === 'r' || first === 'B' || first === 'b')
      && (literal[1] === '\'' || literal[1] === '"')) {
      prefixLen = 1
      isRaw = first === 'R' || first === 'r'
    }
  }
  const rest = literal.slice(prefixLen)
  if (rest.length >= 6) {
    const q3 = rest.slice(0, 3)
    if ((q3 === '\'\'\'' || q3 === '"""') && rest.endsWith(q3)) {
      return { open: literal.slice(0, prefixLen + 3), body: rest.slice(3, -3), close: q3, isRaw }
    }
  }
  if (rest.length >= 2) {
    const q1 = rest[0]!
    if ((q1 === '\'' || q1 === '"') && rest.endsWith(q1)) {
      return { open: literal.slice(0, prefixLen + 1), body: rest.slice(1, -1), close: q1, isRaw }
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
    if (connectionStringSecretKeys.has(key) && valEnd > valStart) {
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

interface RedactionSpan {
  readonly start: number
  readonly end: number
  readonly replacement: string
}

/**
 * Losslessly decodes standard BigQuery string escapes (`\\`, `\'`, `\"`, `\n`, `\r`, `\t`) while recording
 * `rawOffset[decodedIdx] = bodyIdx` (with sentinel `rawOffset[decoded.length] = body.length`) so redaction spans
 * can be spliced directly back into the original raw literal body without disturbing any untouched escapes.
 */
function decodeBigQueryLiteralWithMap(body: string): { readonly decoded: string; readonly rawOffset: number[] } {
  const chars: string[] = []
  const rawOffset: number[] = []
  let i = 0
  while (i < body.length) {
    if (body[i] === '\\' && i + 1 < body.length) {
      const esc = body[i + 1]!
      if (esc === '\\' || esc === '\'' || esc === '"') {
        rawOffset.push(i)
        chars.push(esc)
        i += 2
        continue
      }
      if (esc === 'n') { rawOffset.push(i); chars.push('\n'); i += 2; continue }
      if (esc === 'r') { rawOffset.push(i); chars.push('\r'); i += 2; continue }
      if (esc === 't') { rawOffset.push(i); chars.push('\t'); i += 2; continue }
    }
    rawOffset.push(i)
    chars.push(body[i]!)
    i++
  }
  rawOffset.push(body.length)
  return { decoded: chars.join(''), rawOffset }
}

function escapeBigQueryReplacement(replacement: string, close: string, touchesBodyEnd: boolean): string {
  const escapedBackslashes = replacement.replaceAll('\\', '\\\\')
  if (close === '\'') return escapedBackslashes.replaceAll('\'', '\\\'')
  if (close === '"') return escapedBackslashes.replaceAll('"', '\\"')
  if (close === '\'\'\'') {
    let out = escapedBackslashes.replaceAll('\'\'\'', '\\\'\\\'\\\'')
    if (touchesBodyEnd && out.endsWith('\'')) out = out.slice(0, -1) + '\\\''
    return out
  }
  if (close === '"""') {
    let out = escapedBackslashes.replaceAll('"""', '\\"\\"\\"')
    if (touchesBodyEnd && out.endsWith('"')) out = out.slice(0, -1) + '\\"'
    return out
  }
  return escapedBackslashes
}

/** Unescapes a dynamic SQL string literal, runs the redactor at `depth`, and re-escapes only replaced spans when redacting. */
function redactNestedSqlLiteral(literal: string, dialect: QueryHistoryDialect, depth: number): string | undefined {
  if (depth > maxNestedRedactionDepth) return undefined
  const unwrapped = unwrapStringLiteral(literal)
  if (!unwrapped || !unwrapped.body.trim()) return undefined
  const isSingleTsql = dialect === 'sqlserver' && unwrapped.close === '\''

  if (dialect === 'bigquery' && !unwrapped.isRaw) {
    const { decoded, rawOffset } = decodeBigQueryLiteralWithMap(unwrapped.body)
    const spans = collectRedactionSpans(decoded, dialect, depth)
    if (!spans.length) return undefined
    let out = ''
    let rawCursor = 0
    for (const span of spans) {
      const rawStart = rawOffset[span.start] ?? unwrapped.body.length
      const rawEnd = rawOffset[span.end] ?? unwrapped.body.length
      if (rawStart < rawCursor) continue
      const escapedRepl = escapeBigQueryReplacement(span.replacement, unwrapped.close, rawEnd === unwrapped.body.length)
      out += unwrapped.body.slice(rawCursor, rawStart) + escapedRepl
      rawCursor = rawEnd
    }
    out += unwrapped.body.slice(rawCursor)
    return `${unwrapped.open}${out}${unwrapped.close}`
  }

  const innerSql = isSingleTsql
    ? unwrapped.body.replaceAll('\'\'', '\'')
    : unwrapped.body
  const innerRes = redactCredentialDdlInner(innerSql, dialect, depth)
  if (!innerRes.redacted) return undefined
  const reEscaped = isSingleTsql
    ? innerRes.sqlText.replaceAll('\'', '\'\'')
    : innerRes.sqlText
  return `${unwrapped.open}${reEscaped}${unwrapped.close}`
}

/**
 * Scans SQL text with a dialect-aware lexer (ignoring comments and non-credential strings) and redacts string/hex literals
 * carrying credentials, encryption passphrases, stored-proc secret args, passphrase functions, connection-string
 * passwords, and nested dynamic SQL (`EXEC(...)` / `sp_executesql`) to `'***REDACTED***'`.
 */
export function redactCredentialDdl(sql: string, dialect: QueryHistoryDialect = 'sqlserver'): { readonly sqlText: string; readonly redacted: boolean } {
  return redactCredentialDdlInner(sql, dialect, 0)
}

function redactCredentialDdlInner(sql: string, dialect: QueryHistoryDialect, depth: number): { readonly sqlText: string; readonly redacted: boolean } {
  if (!sql) return { sqlText: sql, redacted: false }
  const spans = collectRedactionSpans(sql, dialect, depth)
  if (!spans.length) return { sqlText: sql, redacted: false }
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

function collectRedactionSpans(sql: string, dialect: QueryHistoryDialect, depth: number): readonly RedactionSpan[] {
  if (!sql) return []
  const tokens = scanSignificantTokens(sql, dialect)
  if (!tokens.length) return []

  const replacements = new Map<number, RedactionSpan>()
  const markReplace = (token: ScanToken, replacement: string = redactedLiteral) => {
    if (!replacements.has(token.start)) {
      replacements.set(token.start, { start: token.start, end: token.end, replacement })
    }
  }

  // Precompute matching ')' for every '(' in one O(N) pass so neither unclosed nor nested matched '(' can cause quadratic rescans.
  const matchingClose = new Int32Array(tokens.length).fill(-1)
  const openParens: number[] = []
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!
    if (isPunctCode(sql, t, CH_LPAREN)) {
      openParens.push(idx)
    } else if (isPunctCode(sql, t, CH_RPAREN) && openParens.length > 0) {
      matchingClose[openParens.pop()!] = idx
    }
  }
  const nestedScanned = new Set<number>()
  let execCoverEnd = -1
  const unclosedScanLimit = 32

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const next = tokens[i + 1]
    const next2 = tokens[i + 2]

    // 1. Direct credential keyword or @variable / [bracketed] identifier followed by '=' <string|hex> or <string|hex>
    if (isNameToken(tok) && directSecretKeywords.has(tok.upper)) {
      if (isPunctCode(sql, next, CH_EQ) && isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
      // For bare words (e.g. `PASSWORD '...'`, `MEDIAPASSWORD '...'`)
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
        else if (isPunctCode(sql, next3, CH_EQ) && isSecretValueToken(next4)) markReplace(next4!)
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
    if (isNameToken(tok) && secretFirstArgFunctions.has(tok.upper) && isPunctCode(sql, next, CH_LPAREN)) {
      if (isSecretValueToken(next2)) {
        markReplace(next2!)
        continue
      }
    }

    // 5. OPENROWSET / OPENDATASOURCE connection strings (including positional 'server';'user';'password' form), plus CONNECTION_OPTIONS / @provstr
    if (isNameToken(tok) && (tok.upper === 'OPENROWSET' || tok.upper === 'OPENDATASOURCE') && isPunctCode(sql, next, CH_LPAREN)) {
      const openIdx = i + 1
      const closeIdx = matchingClose[openIdx]!
      const limitIdx = closeIdx >= 0 ? closeIdx : Math.min(tokens.length, openIdx + unclosedScanLimit)
      let argIndex = 0
      let arg1SemiIndex = 0
      const isOpenRowset = tok.upper === 'OPENROWSET'
      for (let j = openIdx + 1; j < limitIdx; j++) {
        const inner = tokens[j]!
        if (closeIdx < 0 && isStmtStartWord(inner)) break
        if (isPunctCode(sql, inner, CH_LPAREN)) {
          // Jump over nested matched '(...)' in O(1); nested calls are visited at their own outer-loop index.
          const innerClose = matchingClose[j]!
          if (innerClose >= 0) j = innerClose
          continue
        }
        if (isPunctCode(sql, inner, CH_COMMA)) { argIndex++; continue }
        if (isOpenRowset && argIndex === 1) {
          if (isPunctCode(sql, inner, CH_SEMI)) { arg1SemiIndex++; continue }
          if (arg1SemiIndex === 2 && isSecretValueToken(inner)) {
            markReplace(inner)
            continue
          }
        }
        if (inner.kind === 'string') {
          const scrubbed = scrubConnectionStringLiteral(sql.slice(inner.start, inner.end))
          if (scrubbed !== undefined) markReplace(inner, scrubbed)
        }
      }
      continue
    }
    if (isNameToken(tok) && connectionStringKeywords.has(tok.upper) && isPunctCode(sql, next, CH_EQ) && next2?.kind === 'string') {
      const scrubbed = scrubConnectionStringLiteral(sql.slice(next2.start, next2.end))
      if (scrubbed !== undefined) markReplace(next2, scrubbed)
      continue
    }

    // 6. Legacy credential stored procedures (named & positional args, including `{ encrypt N'...' }`) — strictly O(1) bounded scan per call
    if (isNameToken(tok) && Object.hasOwn(credentialProcs, tok.upper)) {
      const spec = credentialProcs[tok.upper]!
      let posIndex = 0
      let namedSeen = false
      let j = i + 1
      while (j < tokens.length && posIndex < maxScannedProcArgs) {
        const firstTok = tokens[j]!
        if (isStmtBoundary(sql, firstTok) || isStmtStartWord(firstTok) || isPunctCode(sql, firstTok, CH_RPAREN)) break
        const isNamedHere = firstTok.kind === 'variable' && isPunctCode(sql, tokens[j + 1], CH_EQ)
        if (!namedSeen && !isNamedHere && posIndex > spec.maxPositional) break

        // Parse one argument up to ',' or statement/line/enclosing-')' boundary; jump only across matched '(...)' so unclosed '(' cannot bypass boundaries.
        const argStart = j
        while (j < tokens.length) {
          const cur = tokens[j]!
          if (isStmtBoundary(sql, cur)) break
          if (isPunctCode(sql, cur, CH_COMMA) || isPunctCode(sql, cur, CH_RPAREN)) break
          if (isStmtStartWord(cur)) break
          const spansEq = isPunctCode(sql, tokens[j - 1], CH_EQ)
            || (j === argStart + 1 && firstTok.kind === 'variable' && isPunctCode(sql, cur, CH_EQ))
          if (j > argStart && cur.line > tokens[j - 1]!.line && !spansEq) break
          if (isPunctCode(sql, cur, CH_LPAREN) && matchingClose[j]! >= 0) {
            j = matchingClose[j]! + 1
            continue
          }
          j++
        }
        const argLen = j - argStart
        if (argLen >= 3 && firstTok.kind === 'variable' && isPunctCode(sql, tokens[argStart + 1], CH_EQ)) {
          namedSeen = true
          const paramName = firstTok.upper!
          if (spec.named.has(paramName)) {
            const scanEnd = Math.min(j, argStart + 2 + unclosedScanLimit)
            for (let k = argStart + 2; k < scanEnd; k++) {
              if (isSecretValueToken(tokens[k])) markReplace(tokens[k]!)
            }
          }
        } else if (!namedSeen && argLen >= 1) {
          if (spec.positional.includes(posIndex)) {
            const scanEnd = Math.min(j, argStart + unclosedScanLimit)
            for (let k = argStart; k < scanEnd; k++) {
              if (isSecretValueToken(tokens[k])) markReplace(tokens[k]!)
            }
          }
        }
        posIndex++
        if (j < tokens.length && isPunctCode(sql, tokens[j], CH_COMMA)) {
          j++
          continue
        }
        break
      }
      continue
    }

    // 7. Dynamic SQL passed to EXEC(...) / EXECUTE(...), sp_executesql, or BigQuery EXECUTE IMMEDIATE (bounded recursion)
    if (depth < maxNestedRedactionDepth) {
      if (tok.kind === 'word' && (tok.upper === 'EXEC' || tok.upper === 'EXECUTE') && isPunctCode(sql, next, CH_LPAREN)) {
        const openIdx = i + 1
        const closeIdx = matchingClose[openIdx]!
        if (closeIdx >= 0 && closeIdx <= execCoverEnd) continue
        if (closeIdx > execCoverEnd) execCoverEnd = closeIdx
        const limitIdx = closeIdx >= 0 ? closeIdx : Math.min(tokens.length, openIdx + unclosedScanLimit)
        for (let j = openIdx + 1; j < limitIdx; j++) {
          const inner = tokens[j]!
          if (closeIdx < 0 && (isStmtBoundary(sql, inner) || isStmtStartWord(inner))) break
          if (inner.kind === 'string' && !nestedScanned.has(j)) {
            nestedScanned.add(j)
            const nested = redactNestedSqlLiteral(sql.slice(inner.start, inner.end), dialect, depth + 1)
            if (nested !== undefined) markReplace(inner, nested)
          }
        }
        continue
      }
      if (dialect === 'bigquery' && tok.kind === 'word' && tok.upper === 'EXECUTE' && next?.kind === 'word' && next.upper === 'IMMEDIATE' && next2?.kind === 'string') {
        if (!nestedScanned.has(i + 2)) {
          nestedScanned.add(i + 2)
          const nested = redactNestedSqlLiteral(sql.slice(next2.start, next2.end), dialect, depth + 1)
          if (nested !== undefined) markReplace(next2, nested)
        }
        continue
      }
      if (isNameToken(tok) && tok.upper === 'SP_EXECUTESQL') {
        let posIndex = 0
        let namedSeen = false
        let j = i + 1
        while (j < tokens.length && posIndex < maxScannedProcArgs) {
          const firstTok = tokens[j]!
          if (isStmtBoundary(sql, firstTok) || isStmtStartWord(firstTok) || isPunctCode(sql, firstTok, CH_RPAREN)) break
          const argStart = j
          while (j < tokens.length) {
            const cur = tokens[j]!
            if (isStmtBoundary(sql, cur)) break
            if (isPunctCode(sql, cur, CH_COMMA) || isPunctCode(sql, cur, CH_RPAREN)) break
            if (isStmtStartWord(cur)) break
            const spansEq = isPunctCode(sql, tokens[j - 1], CH_EQ)
              || (j === argStart + 1 && firstTok.kind === 'variable' && isPunctCode(sql, cur, CH_EQ))
            if (j > argStart && cur.line > tokens[j - 1]!.line && !spansEq) break
            if (isPunctCode(sql, cur, CH_LPAREN) && matchingClose[j]! >= 0) {
              j = matchingClose[j]! + 1
              continue
            }
            j++
          }
          const argLen = j - argStart
          if (argLen >= 3 && firstTok.kind === 'variable' && isPunctCode(sql, tokens[argStart + 1], CH_EQ)) {
            namedSeen = true
            const paramName = firstTok.upper!
            if ((paramName === 'STMT' || paramName === 'STATEMENT') && j > execCoverEnd) {
              if (argLen > unclosedScanLimit) execCoverEnd = Math.max(execCoverEnd, j)
              for (let k = argStart + 2; k < j; k++) {
                const candidate = tokens[k]!
                if (candidate.kind === 'string' && !nestedScanned.has(k)) {
                  nestedScanned.add(k)
                  const nested = redactNestedSqlLiteral(sql.slice(candidate.start, candidate.end), dialect, depth + 1)
                  if (nested !== undefined) markReplace(candidate, nested)
                }
              }
            }
          } else if (!namedSeen && posIndex === 0 && argLen >= 1 && j > execCoverEnd) {
            if (argLen > unclosedScanLimit) execCoverEnd = Math.max(execCoverEnd, j)
            for (let k = argStart; k < j; k++) {
              const candidate = tokens[k]!
              if (candidate.kind === 'string' && !nestedScanned.has(k)) {
                nestedScanned.add(k)
                const nested = redactNestedSqlLiteral(sql.slice(candidate.start, candidate.end), dialect, depth + 1)
                if (nested !== undefined) markReplace(candidate, nested)
              }
            }
          }
          posIndex++
          if (j < tokens.length && isPunctCode(sql, tokens[j], CH_COMMA)) {
            j++
            continue
          }
          break
        }
      }
    }
  }

  if (!replacements.size) return []
  return [...replacements.values()].sort((a, b) => a.start - b.start)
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
