// Shared contracts and pure connection-string helpers for SSIS Studio Connection Managers (PR 2C).
// Erasable TypeScript (no runtime imports) so plain Node scripts can load shared IPC modules.

import type { ConnectionOptions } from '../contracts'

export const ssisConnectionKinds = [
  'oledb',
  'adonet',
  'flatfile',
  'http',
  'smtp',
  'file',
  'excel',
  'custom'
] as const
export type SsisConnectionKind = typeof ssisConnectionKinds[number]

export const ssisConnectionScopes = ['project', 'package'] as const
export type SsisConnectionScope = typeof ssisConnectionScopes[number]

export const ssisConnectionLimits = {
  maxConnectionStringChars: 8192,
  maxCreationNameChars: 512,
  maxDescriptionChars: 2048,
  maxExpressionNameChars: 256,
  maxExpressionChars: 8192,
  maxExpressionsPerConnection: 64,
  maxDiagnosticChars: 2048,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 60,
  defaultTimeoutSeconds: 15
} as const

export const ssisConnectionExpressionProperties: Readonly<Record<SsisConnectionKind, readonly string[]>> = {
  oledb: ['ConnectionString', 'ServerName', 'InitialCatalog', 'UserName', 'RetainSameConnection'],
  adonet: ['ConnectionString', 'ServerName', 'InitialCatalog', 'UserName', 'RetainSameConnection'],
  flatfile: ['ConnectionString', 'CodePage', 'HeaderRowsToSkip'],
  http: ['ConnectionString', 'ServerURL', 'ServerUserName', 'TimeOut'],
  smtp: ['ConnectionString', 'SmtpServer', 'UseWindowsAuthentication', 'EnableSsl'],
  file: ['ConnectionString'],
  excel: ['ConnectionString', 'ExcelFilePath'],
  custom: ['ConnectionString', 'ServerName', 'InitialCatalog']
}

export interface SsisPropertyExpressionView {
  readonly name: string
  readonly expression: string
}

/** Structured non-secret fields extracted from an SSIS connection string. Never includes passwords. */
export interface SsisConnectionParsedFields {
  readonly server?: string
  readonly database?: string
  readonly userId?: string
  readonly integratedSecurity?: boolean
  readonly provider?: string
  readonly encrypt?: boolean | 'strict'
  readonly trustServerCertificate?: boolean
  readonly filePath?: string
  readonly url?: string
  readonly smtpServer?: string
  readonly useWindowsAuth?: boolean
  readonly enableSsl?: boolean
  readonly timeoutSeconds?: number
}

/** Renderer-safe view of a Project or Package SSIS Connection Manager. Never contains plaintext passwords. */
export interface SsisConnectionManagerView {
  readonly id: string
  readonly projectId: string
  readonly projectName: string
  readonly scope: SsisConnectionScope
  readonly packageId?: string
  readonly packageName?: string
  readonly dtsId: string
  readonly name: string
  readonly creationName: string
  readonly kind: SsisConnectionKind
  readonly description?: string
  readonly delayValidation: boolean
  readonly retainSameConnection: boolean
  readonly sanitizedConnectionString: string
  readonly hasPassword: boolean
  readonly secretSlotOwnerId: string
  readonly parsedFields: SsisConnectionParsedFields
  readonly propertyExpressions: readonly SsisPropertyExpressionView[]
  readonly isSqlServerTarget: boolean
  readonly relativePath?: string
  /** The version of the package or `.conmgr` this was read from. */
  readonly fileSha256?: string
}

/** The connection a task refers to by id, name or reference path; null for none, or one that is not in the list. */
export function connectionByReference<T extends Pick<SsisConnectionManagerView, 'id' | 'dtsId' | 'name' | 'scope'>>(reference: string, connections: readonly T[]): T | null {
  const wanted = reference.trim().toLowerCase().replace(/:external$/, '')
  if (!wanted) return null
  const named = (names: (c: T) => readonly string[]) => connections.find(c => names(c).some(name => name.toLowerCase() === wanted))
  const path = (c: T, scope: SsisConnectionScope) => `${scope === 'project' ? 'Project' : 'Package'}.ConnectionManagers[${c.name}]`
  // A project and a package connection may share a name, so what names only one of them goes first.
  return named(c => [c.dtsId, c.id, path(c, c.scope)]) ?? named(c => [c.name, path(c, 'package'), path(c, 'project')]) ?? null
}

export interface SsisSaveConnectionManagerInput {
  readonly projectId: string
  readonly scope: SsisConnectionScope
  readonly packageId?: string
  readonly originalId?: string
  readonly name: string
  readonly creationName: string
  readonly description?: string
  readonly delayValidation: boolean
  readonly retainSameConnection: boolean
  /** Non-secret connection string; passwords route exclusively through write-only `ssisStudio.setSecret`. */
  readonly connectionString: string
  readonly httpServerUserName?: string
  readonly clearPassword?: boolean
  readonly secretSlotOwnerId?: string
  readonly propertyExpressions: readonly SsisPropertyExpressionView[]
  readonly baseSha256?: string
  readonly requestId?: string
}

export interface SsisDeleteConnectionManagerInput {
  readonly projectId: string
  readonly scope: SsisConnectionScope
  readonly packageId?: string
  readonly connectionManagerId: string
  readonly requestId?: string
}

export interface SsisMoveConnectionScopeInput {
  readonly projectId: string
  readonly sourceScope: SsisConnectionScope
  readonly packageId?: string
  readonly targetScope: SsisConnectionScope
  readonly targetPackageId?: string
  readonly connectionManagerId: string
  readonly requestId?: string
}

export interface SsisTestConnectionDraft {
  readonly creationName: string
  readonly connectionString: string
  readonly secretSlotOwnerId?: string
  readonly clearPassword?: boolean
}

export interface SsisTestConnectionInput {
  readonly projectId: string
  readonly scope: SsisConnectionScope
  readonly packageId?: string
  readonly connectionManagerId?: string
  readonly draft?: SsisTestConnectionDraft
  /** Optional live Varia SQL Server connection handle (SQL-Server-only per Providers.cs). */
  readonly connectionId?: string
  readonly timeoutSeconds?: number
  readonly requestId?: string
}

export type SsisTestConnectionStatus = 'succeeded' | 'failed' | 'unsupported' | 'untrusted'
export type SsisTestConnectionEngine = 'sqlclient' | 'ssishost' | 'none'

export interface SsisTestConnectionResult {
  readonly ok: boolean
  readonly status: SsisTestConnectionStatus
  readonly engine: SsisTestConnectionEngine
  readonly elapsedMs: number
  readonly message: string
  readonly details?: string
  readonly code?: string
}

export interface SsisOpenInSqlWorkbenchInput {
  readonly projectId: string
  readonly scope: SsisConnectionScope
  readonly packageId?: string
  readonly connectionManagerId: string
  readonly initialSql?: string
  readonly requestId?: string
}

/** Sanitized SQL Workbench handoff plan produced by Main without ever exposing raw passwords to the renderer. */
export interface SsisSqlWorkbenchBridgePlan {
  readonly connectionName: string
  readonly server: string
  readonly database: string
  readonly authentication: ConnectionOptions['authentication']
  readonly user?: string
  readonly encrypt: boolean
  readonly trustServerCertificate: boolean
  readonly matchedProfileId?: string
  readonly matchedProfileName?: string
  readonly hasSavedPassword: boolean
  readonly options: Omit<ConnectionOptions, 'password'>
  readonly initialSql?: string
}

// ============================================================================
// Main-only Varia.Backend RPC shapes for Connection Managers (PR 2C)
// ============================================================================

export interface BackendSsisConnectionDetailDto {
  readonly scope: SsisConnectionScope
  readonly packageRelativePath?: string
  readonly dtsId: string
  readonly name: string
  readonly creationName: string
  readonly description?: string
  readonly delayValidation: boolean
  readonly retainSameConnection: boolean
  readonly sanitizedConnectionString: string
  readonly httpServerUserName?: string
  readonly hasPassword: boolean
  readonly secretSlotOwnerId: string
  readonly propertyExpressions: readonly SsisPropertyExpressionView[]
  readonly relativePath?: string
  readonly fileSha256?: string
}

export interface BackendSsisListConnectionsResult {
  readonly connections: readonly BackendSsisConnectionDetailDto[]
}

export interface BackendSsisSaveConnectionResult {
  readonly connection: BackendSsisConnectionDetailDto
}

export interface BackendSsisDeleteConnectionResult {
  readonly deleted: boolean
}

export interface BackendSsisTestConnectionResult {
  readonly ok: boolean
  readonly status: 'succeeded' | 'failed' | 'requires_host' | 'untrusted'
  readonly engine: SsisTestConnectionEngine
  readonly elapsedMs: number
  readonly message: string
  readonly details?: string
  readonly code?: string
  /** Returned only when status === 'requires_host' so Main can dispatch non-SQL providers to Varia.SsisHost on Windows. */
  readonly hostCreationName?: string
  readonly hostSanitizedConnectionString?: string
  readonly hostSecretSlotOwnerId?: string
  /** True when a non-SQL connection's password exists only encrypted on disk and must be staged in session memory before SsisHost testing. */
  readonly hostRequiresSessionPassword?: boolean
}

export interface SsisStudioConnectionMainMethods {
  'ssisStudio.listConnections': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly isStandalone?: boolean
    }
    result: BackendSsisListConnectionsResult
  }
  'ssisStudio.saveConnection': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly isStandalone?: boolean
      readonly scope: SsisConnectionScope
      readonly packageRelativePath?: string
      readonly originalDtsId?: string
      readonly originalRelativePath?: string
      readonly name: string
      readonly creationName: string
      readonly description?: string
      readonly delayValidation: boolean
      readonly retainSameConnection: boolean
      readonly connectionString: string
      readonly httpServerUserName?: string
      readonly clearPassword?: boolean
      readonly secretSlotOwnerId?: string
      readonly propertyExpressions: readonly SsisPropertyExpressionView[]
      readonly baseSha256?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: BackendSsisSaveConnectionResult
  }
  'ssisStudio.deleteConnection': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly isStandalone?: boolean
      readonly scope: SsisConnectionScope
      readonly packageRelativePath?: string
      readonly dtsId?: string
      readonly relativePath?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: BackendSsisDeleteConnectionResult
  }
  'ssisStudio.moveConnectionScope': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly sourceScope: SsisConnectionScope
      readonly sourcePackageRelativePath?: string
      readonly targetScope: SsisConnectionScope
      readonly targetPackageRelativePath?: string
      readonly dtsId?: string
      readonly relativePath?: string
      readonly confirmedPasswordRemoval?: string
    }
    result: BackendSsisSaveConnectionResult
  }
  'ssisStudio.testConnection': {
    params: {
      readonly solutionSessionId: string
      readonly rootPath: string
      readonly projectPath: string
      readonly projectKey: string
      readonly isStandalone?: boolean
      readonly trusted: boolean
      readonly scope: SsisConnectionScope
      readonly packageRelativePath?: string
      readonly dtsId?: string
      readonly relativePath?: string
      readonly draft?: SsisTestConnectionDraft
      readonly connectionId?: string
      readonly timeoutSeconds?: number
    }
    result: BackendSsisTestConnectionResult
  }
}

// ============================================================================
// Pure Connection-String Sanitization, Classification & Structured Field Helpers
// ============================================================================

const sensitiveConnectionKeys = new Set([
  'password',
  'pwd',
  'user password',
  'proxypassword',
  'proxy password',
  'access token',
  'accesstoken',
  'sharedaccesskey',
  'accountkey',
  'clientsecret',
  'client secret',
  'user secret'
])

/** Normalizes SQL Server host aliases (`.`, `(local)`, `127.0.0.1`, `tcp:`/`np:`/`lpc:` prefixes) for cross-workspace matching. */
export function normalizeSsisServerName(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  const noPrefix = trimmed.replace(/^(tcp|np|lpc):/i, '')
  if (noPrefix === '.' || noPrefix === '(local)' || noPrefix === 'localhost' || noPrefix === '127.0.0.1') {
    return 'localhost'
  }
  return noPrefix
}

export function splitConnectionSegments(input: string): string[] {
  const segments: string[] = []
  let current = ''
  let seenEquals = false
  let atValueStart = false
  let quote: '"' | '\'' | null = null
  let inBrace = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (inBrace) {
      current += ch
      if (ch === '}') {
        if (i + 1 < input.length && input[i + 1] === '}') {
          current += input[++i]!
        } else {
          inBrace = false
        }
      }
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) {
        if (i + 1 < input.length && input[i + 1] === quote) {
          current += input[++i]!
        } else {
          quote = null
        }
      }
      continue
    }
    if (!seenEquals) {
      if (ch === '=') {
        seenEquals = true
        atValueStart = true
        current += ch
      } else if (ch === ';') {
        segments.push(current)
        current = ''
      } else {
        current += ch
      }
      continue
    }
    if (atValueStart) {
      if (/\s/.test(ch)) {
        current += ch
        continue
      }
      atValueStart = false
      if (ch === '{') {
        inBrace = true
        current += ch
        continue
      }
      if (ch === '"' || ch === '\'') {
        quote = ch
        current += ch
        continue
      }
    }
    if (ch === ';') {
      segments.push(current)
      current = ''
      seenEquals = false
      atValueStart = false
    } else {
      current += ch
    }
  }
  if (current.length > 0) segments.push(current)
  return segments
}

function unquoteValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\'')))) {
    const q = trimmed[0]
    return trimmed.slice(1, -1).replaceAll(q + q, q)
  }
  return trimmed
}

function quoteIfNeeded(value: string): string {
  if (/[;="']/.test(value) || /^\s|\s$/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

/** Strips sensitive keys (Password, Pwd, AccessToken, etc.) from a semicolon-delimited SSIS connection string. */
export function sanitizeSsisConnectionString(connectionString: string): { readonly sanitized: string; readonly hadSensitive: boolean } {
  if (!connectionString) return { sanitized: '', hadSensitive: false }
  const trimmedUrl = connectionString.trim()
  if (/^https?:\/\//i.test(trimmedUrl)) {
    // A URL can contain path parameters and repeated semicolons. Do not
    // reconstruct it as a provider keyword list or forward credentials.
    try {
      const url = new URL(trimmedUrl)
      const secret = url.username || url.password || trimmedUrl.split(/[?&;#]/).some(part => {
        const eq = part.indexOf('=')
        return eq > 0 && /(?:password|pwd|passphrase|secret|secretkey|token|apikey|accesskey|accountkey|privatekey|sharedaccesssignature|^sig|^signature|^serviceaccountjson)$/i
          .test(decodeURIComponent(part.slice(0, eq)).replace(/[^a-z0-9]/gi, ''))
      })
      if (!secret) return { sanitized: trimmedUrl, hadSensitive: false }
    } catch { /* Malformed URL. The save handler will require a valid one. */ }
    return { sanitized: '', hadSensitive: true }
  }
  const kept: string[] = []
  let hadSensitive = false
  for (const seg of splitConnectionSegments(connectionString)) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim().toLowerCase()
      if (sensitiveConnectionKeys.has(key)) {
        hadSensitive = true
        continue
      }
    }
    kept.push(seg)
  }
  if (kept.length === 0) return { sanitized: '', hadSensitive }
  const trailing = connectionString.trimEnd().endsWith(';')
  const joined = kept.join(';')
  return {
    sanitized: trailing && !joined.endsWith(';') ? `${joined};` : joined,
    hadSensitive
  }
}

export function classifySsisConnectionKind(creationName: string, connectionString?: string): SsisConnectionKind {
  const upper = (creationName || '').trim().toUpperCase()
  if (upper === 'OLEDB' || upper.startsWith('OLEDB:')) return 'oledb'
  if (upper === 'ADO.NET' || upper.startsWith('ADO.NET:')) return 'adonet'
  if (upper === 'FLATFILE' || upper.startsWith('FLATFILE:')) return 'flatfile'
  if (upper === 'HTTP' || upper.startsWith('HTTP:')) return 'http'
  if (upper === 'SMTP' || upper.startsWith('SMTP:')) return 'smtp'
  if (upper === 'FILE' || upper === 'MULTIFILE' || upper.startsWith('FILE:')) return 'file'
  if (upper === 'EXCEL' || upper.startsWith('EXCEL:')) return 'excel'
  if (connectionString) {
    const lower = connectionString.toLowerCase()
    if (lower.includes('microsoft.ace.oledb') || lower.includes('microsoft.jet.oledb') || lower.includes('excel ')) return 'excel'
  }
  return 'custom'
}

const nonSqlOleDbProviderPatterns = [
  'microsoft.ace.oledb',
  'microsoft.jet.oledb',
  'oraoledb',
  'msdaora',
  'ibmda400',
  'ibmdadb2',
  'pgoledb',
  'mysqlprov',
  'msdasql',
  'sybase'
]

/** Whether an SSIS connection manager targets SQL Server (eligible for cross-platform SqlClient testing & SQL Workbench bridge). */
export function isSqlServerConnectionManager(creationName: string, connectionString?: string): boolean {
  const kind = classifySsisConnectionKind(creationName, connectionString)
  if (kind === 'oledb') {
    const fields = parseSsisConnectionFields(creationName, connectionString ?? '')
    const provider = (fields.provider ?? '').toLowerCase()
    if (provider && nonSqlOleDbProviderPatterns.some(pat => provider.includes(pat))) return false
    return true
  }
  if (kind === 'adonet') {
    const upper = creationName.toUpperCase()
    if (upper === 'ADO.NET' || upper.includes('SQLCLIENT') || upper.includes('SQLCONNECTION')) return true
    return false
  }
  return false
}

export function parseSsisConnectionFields(creationName: string, connectionString: string): SsisConnectionParsedFields {
  const kind = classifySsisConnectionKind(creationName, connectionString)
  const trimmed = (connectionString ?? '').trim()
  if (!trimmed) return {}

  if (kind === 'flatfile' || kind === 'file') {
    return { filePath: trimmed }
  }
  if (kind === 'http' && /^https?:\/\//i.test(trimmed)) {
    return { url: trimmed }
  }

  let server: string | undefined
  let database: string | undefined
  let userId: string | undefined
  let integratedSecurity: boolean | undefined
  let provider: string | undefined
  let encrypt: SsisConnectionParsedFields['encrypt']
  let oleDbEncrypt: SsisConnectionParsedFields['encrypt']
  let trustServerCertificate: boolean | undefined
  let oleDbTrust: boolean | undefined
  let filePath: string | undefined
  let url: string | undefined
  let smtpServer: string | undefined
  let useWindowsAuth: boolean | undefined
  let enableSsl: boolean | undefined
  let timeoutSeconds: number | undefined

  const parseBool = (val: string): boolean | undefined => {
    const low = val.trim().toLowerCase()
    if (low === 'true' || low === 'yes' || low === '1' || low === 'sspi' || low === 'mandatory' || low === 'strict') return true
    if (low === 'false' || low === 'no' || low === '0' || low === 'optional') return false
    return undefined
  }

  for (const seg of splitConnectionSegments(trimmed)) {
    const t = seg.trim()
    if (!t) continue
    const eq = t.indexOf('=')
    if (eq <= 0) {
      if (kind === 'http' && /^https?:\/\//i.test(t)) url = t
      continue
    }
    const key = t.slice(0, eq).trim().toLowerCase()
    if (sensitiveConnectionKeys.has(key)) continue
    const val = unquoteValue(t.slice(eq + 1))

    if (key === 'data source' || key === 'server' || key === 'addr' || key === 'address' || key === 'network address') {
      if (kind === 'excel') filePath = val
      else server = val
    } else if (key === 'initial catalog' || key === 'database') {
      database = val
    } else if (key === 'user id' || key === 'uid' || key === 'user' || key === 'serverusername') {
      userId = val
    } else if (key === 'integrated security' || key === 'trusted_connection') {
      integratedSecurity = parseBool(val)
    } else if (key === 'provider') {
      provider = val
    } else if (key === 'encrypt' || key === 'use encryption for data') {
      const mode = val.trim().toLowerCase() === 'strict' ? 'strict' : parseBool(val)
      if (kind === 'oledb' && key === 'use encryption for data') oleDbEncrypt = mode
      else encrypt = mode
    } else if (key === 'trustservercertificate' || key === 'trust server certificate') {
      if (kind === 'oledb' && key === 'trust server certificate') oleDbTrust = parseBool(val)
      else trustServerCertificate = parseBool(val)
    } else if (key === 'serverurl') {
      url = val
    } else if (key === 'smtpserver') {
      smtpServer = val
    } else if (key === 'usewindowsauthentication') {
      useWindowsAuth = parseBool(val)
    } else if (key === 'enablessl') {
      enableSsl = parseBool(val)
    } else if (key === 'connect timeout' || key === 'connection timeout' || key === 'timeout') {
      const parsed = Number.parseInt(val, 10)
      if (Number.isFinite(parsed) && parsed > 0) timeoutSeconds = parsed
    }
  }

  // SSIS uses the OLE DB properties even if a legacy editor appended SqlClient aliases.
  encrypt = oleDbEncrypt ?? encrypt
  trustServerCertificate = oleDbTrust ?? trustServerCertificate
  return {
    ...(server !== undefined ? { server } : {}),
    ...(database !== undefined ? { database } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(integratedSecurity !== undefined ? { integratedSecurity } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(encrypt !== undefined ? { encrypt } : {}),
    ...(trustServerCertificate !== undefined ? { trustServerCertificate } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(smtpServer !== undefined ? { smtpServer } : {}),
    ...(useWindowsAuth !== undefined ? { useWindowsAuth } : {}),
    ...(enableSsl !== undefined ? { enableSsl } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {})
  }
}

function preservedExtraSegments(existingConnectionString: string | undefined, managedKeys: ReadonlySet<string>): { readonly extras: string[]; readonly keys: Set<string> } {
  const extras: string[] = []
  const keys = new Set<string>()
  if (!existingConnectionString) return { extras, keys }
  for (const seg of splitConnectionSegments(existingConnectionString)) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim().toLowerCase()
    if (sensitiveConnectionKeys.has(key) || managedKeys.has(key)) continue
    extras.push(trimmed)
    keys.add(key)
  }
  return { extras, keys }
}

const sqlManagedKeys = new Set([
  'data source', 'server', 'addr', 'address', 'network address',
  'initial catalog', 'database',
  'integrated security', 'trusted_connection', 'user id', 'uid', 'user',
  'encrypt', 'use encryption for data', 'trustservercertificate', 'trust server certificate',
  'connect timeout', 'connection timeout', 'timeout'
])
const oledbManagedKeys = new Set([...sqlManagedKeys, 'provider'])
const smtpManagedKeys = new Set(['smtpserver', 'usewindowsauthentication', 'enablessl'])
const excelManagedKeys = new Set(['provider', 'data source', 'server'])

export function isMsOleDbSql19(provider: string): boolean {
  return /^MSOLEDBSQL19(?:\.1)?$/i.test(provider.trim())
}

/**
 * Builds a clean, non-secret SSIS connection string from structured editor fields while preserving
 * any unrecognized non-secret keywords from `existingConnectionString`.
 */
export function buildSsisConnectionString(
  kind: SsisConnectionKind,
  fields: SsisConnectionParsedFields,
  existingConnectionString?: string
): string {
  if (kind === 'flatfile' || kind === 'file') {
    return (fields.filePath ?? '').trim()
  }
  // SSIS reads ConnectionString verbatim as the URL. The user name lives on HttpConnection.
  if (kind === 'http') return fields.url?.trim() ?? ''
  if (kind === 'smtp') {
    const { extras } = preservedExtraSegments(existingConnectionString, smtpManagedKeys)
    const parts: string[] = []
    if (fields.smtpServer?.trim()) parts.push(`SmtpServer=${quoteIfNeeded(fields.smtpServer.trim())}`)
    parts.push(`UseWindowsAuthentication=${fields.useWindowsAuth ? 'True' : 'False'}`)
    parts.push(`EnableSsl=${fields.enableSsl ? 'True' : 'False'}`)
    parts.push(...extras)
    return `${parts.join(';')};`
  }
  if (kind === 'excel') {
    const { extras, keys } = preservedExtraSegments(existingConnectionString, excelManagedKeys)
    const provider = fields.provider?.trim() || 'Microsoft.ACE.OLEDB.12.0'
    const parts: string[] = [`Provider=${quoteIfNeeded(provider)}`]
    if (fields.filePath?.trim()) parts.push(`Data Source=${quoteIfNeeded(fields.filePath.trim())}`)
    if (!keys.has('extended properties')) {
      parts.push('Extended Properties="EXCEL 12.0 XML;HDR=YES"')
    }
    parts.push(...extras)
    return `${parts.join(';')};`
  }

  const { extras } = preservedExtraSegments(existingConnectionString, kind === 'oledb' ? oledbManagedKeys : sqlManagedKeys)
  const parts: string[] = []
  if (fields.server?.trim()) parts.push(`Data Source=${quoteIfNeeded(fields.server.trim())}`)
  if (fields.database?.trim()) parts.push(`Initial Catalog=${quoteIfNeeded(fields.database.trim())}`)
  const provider = fields.provider?.trim() || 'MSOLEDBSQL.1'
  if (kind === 'oledb') parts.push(`Provider=${quoteIfNeeded(provider)}`)
  if (fields.integratedSecurity) {
    parts.push('Integrated Security=SSPI')
  } else if (fields.userId?.trim()) {
    parts.push(`User ID=${quoteIfNeeded(fields.userId.trim())}`)
  }
  if (fields.encrypt !== undefined) {
    // SSIS passes OLE DB strings through IDataInitialize. Driver 18 expects a Boolean,
    // while driver 19 uses named modes and can require strict certificate validation.
    const namedModes = kind === 'oledb' && isMsOleDbSql19(provider)
    const mode = fields.encrypt === 'strict' ? 'Strict'
      : namedModes ? (fields.encrypt ? 'Mandatory' : 'Optional')
        : fields.encrypt ? 'True' : 'False'
    parts.push(`${kind === 'oledb' ? 'Use Encryption for Data' : 'Encrypt'}=${mode}`)
  }
  if (fields.trustServerCertificate !== undefined) {
    const key = kind === 'oledb' ? 'Trust Server Certificate' : 'TrustServerCertificate'
    parts.push(`${key}=${fields.trustServerCertificate ? 'True' : 'False'}`)
  }
  if (fields.timeoutSeconds && fields.timeoutSeconds > 0) {
    parts.push(`Connect Timeout=${Math.floor(fields.timeoutSeconds)}`)
  }
  parts.push(...extras)
  return parts.length > 0 ? `${parts.join(';')};` : ''
}

export function defaultCreationNameForKind(kind: SsisConnectionKind): string {
  switch (kind) {
    case 'oledb': return 'OLEDB'
    case 'adonet': return 'ADO.NET:System.Data.SqlClient.SqlConnection, System.Data, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089'
    case 'flatfile': return 'FLATFILE'
    case 'http': return 'HTTP'
    case 'smtp': return 'SMTP'
    case 'file': return 'FILE'
    case 'excel': return 'EXCEL'
    case 'custom': return 'OLEDB'
  }
}

export function connectionKindLabel(kind: SsisConnectionKind): string {
  switch (kind) {
    case 'oledb': return 'OLE DB'
    case 'adonet': return 'ADO.NET'
    case 'flatfile': return 'Flat File'
    case 'http': return 'HTTP'
    case 'smtp': return 'SMTP'
    case 'file': return 'File'
    case 'excel': return 'Excel'
    case 'custom': return 'Custom'
  }
}

export function connectionSecretSlotOwnerId(scope: SsisConnectionScope, key: string, packageRelativePath?: string): string {
  const normalizedKey = key.trim().toLowerCase()
  if (scope === 'package') {
    const pkg = (packageRelativePath ?? '').trim().replaceAll('\\', '/').toLowerCase()
    return `pkg:${pkg}:${normalizedKey}`
  }
  return `proj:${normalizedKey}`
}
