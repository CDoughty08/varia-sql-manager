import type { PlanStatement } from '../../../shared/plans'
import { isBigQueryConnection, isLiveConnection, type ConnectionAvailability } from '../services/connection-availability'

export type PlanMissingIndex = NonNullable<PlanStatement['diagnostics']>['missingIndexes'][number]

export interface MissingIndexScriptEntry {
  readonly statementId: string
  readonly statementIndex: number
  readonly indexPosition: number
  readonly missingIndex: PlanMissingIndex
  readonly indexName: string
  readonly database: string
  readonly schema: string
  readonly table: string
  readonly displayTarget: string
  readonly equalityColumns: readonly string[]
  readonly inequalityColumns: readonly string[]
  readonly includeColumns: readonly string[]
  readonly sql: string
}

const maxSqlIdentifierLength = 128

/** Strips ASCII/C1 control characters, Unicode format/bidi controls, and line/paragraph separators. */
export function stripControlChars(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, '')
}

/** Unquotes Showplan XML `[...]` bracketed identifiers (`[[db]]]`, `[Order]]Date]`, `[dbo]`) before re-quoting. */
export function unquoteShowplanIdentifier(raw: string): string {
  const cleaned = stripControlChars(raw).trim()
  if (cleaned.length >= 2 && cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return cleaned.slice(1, -1).replace(/\]\]/g, ']')
  }
  return cleaned
}

/** Quotes an unquoted SQL Server identifier with `[...]` and `]` -> `]]` escaping. */
export function quoteSqlIdentifier(raw: string): string {
  const cleaned = stripControlChars(raw)
  return `[${cleaned.replace(/\]/g, ']]')}]`
}

/** Sanitizes an already-unquoted identifier fragment strictly to `[A-Za-z0-9_]`. */
function sanitizeTextSegment(unquoted: string): string {
  return stripControlChars(unquoted)
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** Sanitizes an identifier fragment strictly to `[A-Za-z0-9_]` for generated index names. */
export function sanitizeIndexNameSegment(raw: string): string {
  return sanitizeTextSegment(unquoteShowplanIdentifier(raw))
}

export function formatMissingIndexImpact(impact: number | null | undefined): string {
  if (impact === null || impact === undefined || !Number.isFinite(impact)) return 'Unavailable'
  const decimals = impact > 0 && impact < 0.01 ? 4 : 2
  return `${Number(impact.toFixed(decimals))}%`
}

interface ParsedColumns {
  readonly equalityColumns: readonly string[]
  readonly inequalityColumns: readonly string[]
  readonly includeColumns: readonly string[]
}

function parseMissingIndexColumns(missingIndex: PlanMissingIndex): ParsedColumns {
  const equalityRaw: string[] = []
  const inequalityRaw: string[] = []
  const otherKeyRaw: string[] = []
  const includeRaw: string[] = []

  for (const column of missingIndex.columns) {
    const name = unquoteShowplanIdentifier(column.name)
    if (!name) continue
    const usage = stripControlChars(column.usage).trim().toUpperCase()
    if (usage === 'EQUALITY') equalityRaw.push(name)
    else if (usage === 'INEQUALITY') inequalityRaw.push(name)
    else if (usage === 'INCLUDE') includeRaw.push(name)
    else otherKeyRaw.push(name)
  }

  const seenKeys = new Set<string>()
  const dedup = (items: readonly string[], seen: Set<string>): string[] => {
    const out: string[] = []
    for (const item of items) {
      const key = item.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }

  const equalityColumns = dedup(equalityRaw, seenKeys)
  const inequalityColumns = dedup([...inequalityRaw, ...otherKeyRaw], seenKeys)
  const includeColumns = dedup(includeRaw, new Set(seenKeys))
  return { equalityColumns, inequalityColumns, includeColumns }
}

/**
 * Builds a deterministic, <= 128-character `[A-Za-z0-9_]` index name (`IX_<Table>_<Col1>_<Col2>`)
 * with `_2`, `_3` deduplication when `usedNames` is supplied.
 */
export function buildMissingIndexName(missingIndex: PlanMissingIndex, usedNames?: Set<string>): string {
  const parsed = parseMissingIndexColumns(missingIndex)
  const tableSeg = sanitizeIndexNameSegment(missingIndex.table) || 'Table'
  const keyCols = [...parsed.equalityColumns, ...parsed.inequalityColumns]
  const nameCols = (keyCols.length ? keyCols : parsed.includeColumns).slice(0, 2)
  const colSegs = nameCols.map(column => sanitizeTextSegment(column) || 'Col')
  const rawBase = ['IX', tableSeg, ...colSegs].join('_').replace(/_+/g, '_').replace(/^_+|_+$/g, '') || 'IX_MissingIndex'
  const base = rawBase.slice(0, maxSqlIdentifierLength).replace(/_+$/, '') || 'IX'

  if (!usedNames) return base

  const baseKey = base.toLowerCase()
  if (!usedNames.has(baseKey)) {
    usedNames.add(baseKey)
    return base
  }

  for (let suffixNumber = 2; ; suffixNumber++) {
    const suffix = `_${suffixNumber}`
    const trimmedBase = base.slice(0, Math.max(1, maxSqlIdentifierLength - suffix.length)).replace(/_+$/, '') || 'IX'
    const candidate = `${trimmedBase}${suffix}`
    const candidateKey = candidate.toLowerCase()
    if (!usedNames.has(candidateKey)) {
      usedNames.add(candidateKey)
      return candidate
    }
  }
}

export function generateMissingIndexScript(
  missingIndex: PlanMissingIndex,
  options?: { readonly usedNames?: Set<string> }
): {
  readonly indexName: string
  readonly database: string
  readonly schema: string
  readonly table: string
  readonly displayTarget: string
  readonly equalityColumns: readonly string[]
  readonly inequalityColumns: readonly string[]
  readonly includeColumns: readonly string[]
  readonly sql: string
} {
  const database = unquoteShowplanIdentifier(missingIndex.database)
  const schema = unquoteShowplanIdentifier(missingIndex.schema)
  const table = unquoteShowplanIdentifier(missingIndex.table) || 'Table'
  const { equalityColumns, inequalityColumns, includeColumns } = parseMissingIndexColumns(missingIndex)
  const indexName = buildMissingIndexName(missingIndex, options?.usedNames)
  // One batch may span databases. Keep the schema position empty when Showplan omits it.
  const targetParts = database ? [database, schema, table] : schema ? [schema, table] : [table]
  const targetObject = targetParts.map(part => part ? quoteSqlIdentifier(part) : '').join('.')
  const displayTarget = targetParts.join('.')

  const lines: string[] = [
    '-- Missing Index Suggestion (review against workload, existing indexes, and write overhead before creating)'
  ]
  if (database) lines.push(`-- Database: ${database}`)
  lines.push(`-- Estimated Impact: ${formatMissingIndexImpact(missingIndex.impact)}`)

  const keyColumns = [...equalityColumns, ...inequalityColumns]
  if (keyColumns.length > 0) {
    lines.push(`CREATE NONCLUSTERED INDEX ${quoteSqlIdentifier(indexName)}`)
    const onLine = `ON ${targetObject} (${keyColumns.map(quoteSqlIdentifier).join(', ')})`
    if (includeColumns.length > 0) {
      lines.push(onLine)
      lines.push(`INCLUDE (${includeColumns.map(quoteSqlIdentifier).join(', ')});`)
    } else {
      lines.push(`${onLine};`)
    }
  } else {
    lines.push('-- Warning: No EQUALITY or INEQUALITY key columns were specified in the execution plan.')
    lines.push(`CREATE NONCLUSTERED INDEX ${quoteSqlIdentifier(indexName)}`)
    const onLine = `ON ${targetObject} (/* specify key column(s) */)`
    if (includeColumns.length > 0) {
      lines.push(onLine)
      lines.push(`INCLUDE (${includeColumns.map(quoteSqlIdentifier).join(', ')});`)
    } else {
      lines.push(`${onLine};`)
    }
  }

  return {
    indexName,
    database,
    schema,
    table,
    displayTarget,
    equalityColumns,
    inequalityColumns,
    includeColumns,
    sql: lines.join('\n')
  }
}

export function buildMissingIndexEntries(
  indexes: readonly PlanMissingIndex[],
  statementId = '',
  statementIndex = 0,
  usedNames: Set<string> = new Set<string>()
): MissingIndexScriptEntry[] {
  return indexes.map((missingIndex, indexPosition) => {
    const generated = generateMissingIndexScript(missingIndex, { usedNames })
    return {
      statementId,
      statementIndex,
      indexPosition,
      missingIndex,
      ...generated
    }
  })
}

export function generateMissingIndexBatchScript(indexes: readonly PlanMissingIndex[]): string {
  const usedNames = new Set<string>()
  return indexes
    .map(index => generateMissingIndexScript(index, { usedNames }).sql)
    .join('\n\n')
}

export function collectPlanMissingIndexes(statements: readonly PlanStatement[]): MissingIndexScriptEntry[] {
  const usedNames = new Set<string>()
  const entries: MissingIndexScriptEntry[] = []
  statements.forEach((statement, statementIndex) => {
    const indexes = statement.diagnostics?.missingIndexes
    if (!indexes?.length) return
    entries.push(...buildMissingIndexEntries(indexes, statement.id, statementIndex, usedNames))
  })
  return entries
}

/** Picks a target database for opening a batch of missing-index scripts, falling back to `fallbackDatabase`. */
export function resolveMissingIndexBatchDatabase(
  entries: readonly Pick<MissingIndexScriptEntry, 'database'>[],
  fallbackDatabase?: string
): string | undefined {
  // An unqualified suggestion needs the plan context, even if its siblings specify another database.
  const database = entries[0]?.database
  return database && entries.every(entry => entry.database === database) ? database : fallbackDatabase || undefined
}

export type PlanConnectionRecord = ConnectionAvailability & {
  readonly id?: string
  readonly providerId?: string
  readonly options?: { readonly provider?: string }
}

export interface PlanConnectionStore {
  get?(id: string): PlanConnectionRecord | undefined
  getSnapshot?(): readonly (PlanConnectionRecord & { readonly id: string })[]
}

/** Whether a connection is live (not lost or disconnecting) and supports T-SQL (not BigQuery). */
export function isPlanSqlConnection(connection: PlanConnectionRecord | undefined): boolean {
  return isLiveConnection(connection) && !isBigQueryConnection(connection)
}

/** Resolves a connectionId only when the connection is live and T-SQL capable; returns undefined when unknown/lost/disconnecting/BigQuery. */
export function resolvePlanSqlConnectionId(
  connectionId: string | undefined,
  connections?: PlanConnectionStore
): string | undefined {
  if (!connectionId) return undefined
  if (!connections?.get && !connections?.getSnapshot) return connectionId
  const conn = connections.get
    ? connections.get(connectionId)
    : connections.getSnapshot?.().find(item => item.id === connectionId)
  return isPlanSqlConnection(conn) ? connectionId : undefined
}
