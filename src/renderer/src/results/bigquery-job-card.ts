import { formatBytes, formatDollars, formatSlotTime } from '../../../shared/bigquery/cost'
import { jobTimeText, qualifiedJobId } from '../../../shared/bigquery/history'
import { bigQueryPath } from '../../../shared/bigquery/names'
import { jobLimits } from '../../../shared/bigquery/jobs'
import type { BigQueryDestinationTable, BigQueryJobSummary } from '../../../shared/contracts'
import { parseCrossEngineSql } from '../../../shared/multi-query'
import { formatDuration } from './status'

/** Earliest real-world epoch ms (2000-01-01 UTC) treated as a wall-clock timestamp; synthetic test stubs like `1` are ignored. */
const minWallEpochMs = 946_684_800_000

const singleLineCommentText = (text: string): string => text.replace(/[\r\n\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim()

export interface EditorLineRange {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
}

/**
 * Computes the safe insert edit for a Cross-Engine File tab (`-- #Dialect="sqlserver"` and `-- #Dialect="bigquery"`
 * in one model) so a BigQuery table reference is only placed inside the BigQuery section, never in T-SQL or on a
 * `-- #Dialect` directive line.
 */
export function crossEngineBigQueryInsertEdit(
  fileText: string,
  lineCount: number,
  lineMaxColumn: (line: number) => number,
  refText: string,
  selection?: EditorLineRange | null
): { readonly range: EditorLineRange; readonly text: string } {
  const parsed = parseCrossEngineSql(fileText)
  if (!parsed.ok) {
    const endCol = lineMaxColumn(lineCount)
    return {
      range: { startLineNumber: lineCount, startColumn: endCol, endLineNumber: lineCount, endColumn: endCol },
      text: (endCol > 1 ? '\n' : '') + refText
    }
  }
  const bqStartLine = parsed.bigQueryStartLine
  const bqEndLine = parsed.bigQueryStartLine < parsed.sqlServerStartLine
    ? parsed.sqlServerStartLine - 2
    : lineCount
  if (bqStartLine <= bqEndLine) {
    if (selection && selection.startLineNumber >= bqStartLine && selection.endLineNumber <= bqEndLine) {
      return { range: selection, text: refText }
    }
    const endCol = lineMaxColumn(bqEndLine)
    return {
      range: { startLineNumber: bqEndLine, startColumn: endCol, endLineNumber: bqEndLine, endColumn: endCol },
      text: (endCol > 1 ? '\n' : '') + refText
    }
  }
  // Empty BigQuery section (header immediately followed by the other dialect's header or EOF with no newline).
  const headerLine = Math.max(1, Math.min(lineCount, bqStartLine - 1))
  const headerEndCol = lineMaxColumn(headerLine)
  return {
    range: { startLineNumber: headerLine, startColumn: headerEndCol, endLineNumber: headerLine, endColumn: headerEndCol },
    text: '\n' + refText
  }
}

/** Backtick-quoted GoogleSQL reference for a destination table: `` `project.dataset.table` ``. */
export function destinationSqlRef(destination: BigQueryDestinationTable): string {
  return bigQueryPath(destination.project, destination.dataset, destination.table)
}

/** Middle-ellipsizes long anonymous BigQuery hashes by Unicode code points while leaving readable names intact. */
export function abbreviateSegment(value: string, max = 18): string {
  const points = [...value]
  if (points.length <= max) return value
  const head = Math.max(4, Math.ceil((max - 1) * 0.55))
  const tail = Math.max(4, max - 1 - head)
  return `${points.slice(0, head).join('')}…${points.slice(-tail).join('')}`
}

/** Compact display of `project.dataset.table` for inline and narrow spaces (full SQL ref stays in tooltip/copy). */
export function shortDestinationDisplay(destination: BigQueryDestinationTable): string {
  return `${destination.project}.${abbreviateSegment(destination.dataset, 16)}.${abbreviateSegment(destination.table, 18)}`
}

/** Ready-to-run GoogleSQL SELECT statement targeting a job's destination or temporary result table. */
export function destinationQuerySql(destination: BigQueryDestinationTable, job: Pick<BigQueryJobSummary, 'project' | 'jobId' | 'location'>, label?: string): string {
  const kind = destination.temporary ? 'Temporary result table' : 'Destination table'
  const safeLabel = label ? singleLineCommentText(label) : ''
  const qualifier = safeLabel ? ` (${safeLabel})` : ''
  const id = singleLineCommentText(qualifiedJobId(job.project, job.jobId, job.location))
  return `-- ${kind}${qualifier} from BigQuery job ${id}\nSELECT *\nFROM ${destinationSqlRef(destination)}\nLIMIT 1000;\n`
}

export interface TempTableExpiry {
  readonly label: string
  readonly expired: boolean
  readonly title: string
}

/** Approximate 24-hour expiration state for an anonymous temporary result table, computed from the job's end/creation timestamp. */
export function tempTableExpiry(job: Pick<BigQueryJobSummary, 'endedAt' | 'createdAt' | 'cacheHit'>, nowMs = Date.now()): TempTableExpiry | undefined {
  const anchor = job.endedAt ?? job.createdAt
  if (anchor === undefined || anchor < minWallEpochMs) return undefined
  const expiresAt = anchor + jobLimits.lifetimeMs
  const remaining = expiresAt - nowMs
  const expiryText = jobTimeText(expiresAt)
  if (remaining <= 0) {
    const agoMinutes = Math.max(1, Math.round(-remaining / 60_000))
    const ago = agoMinutes < 60 ? `${agoMinutes}m ago` : `${Math.round(agoMinutes / 60)}h ago`
    return {
      label: `Expired ${ago}`,
      expired: true,
      title: `BigQuery keeps anonymous temporary result tables for about 24 hours (expired around ${expiryText}).`
    }
  }
  if (job.cacheHit) {
    return {
      label: 'Cached · may expire sooner',
      expired: false,
      title: `Cached temporary result table (reused from an earlier job; expires no later than ${expiryText} and may expire sooner if source tables change).`
    }
  }
  const totalMinutes = Math.max(1, Math.floor(remaining / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const span = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
  return {
    label: `Expires in ~${span}`,
    expired: false,
    title: `BigQuery keeps anonymous temporary result tables for about 24 hours (around ${expiryText}).`
  }
}

export interface JobDetailFact {
  readonly label: string
  readonly value: string
  /** Words before the value, in the normal font. */
  readonly lead?: string
  /** An ID or a table name: only these are monospace. */
  readonly mono?: boolean
  /** Span the full width of the details grid so long values stay on one line. */
  readonly wide?: boolean
}

const formatTimestamp = (ms?: number): string | undefined => ms !== undefined && ms >= minWallEpochMs ? jobTimeText(ms) : undefined

/** Structured Job Information facts (BigQuery Console parity) derived from the finished `BigQueryJobSummary`. */
export function jobDetailFacts(job: BigQueryJobSummary, prices: boolean, elapsedMs?: number): JobDetailFact[] {
  const facts: JobDetailFact[] = []
  const push = (label: string, value: string | undefined, mono = false, wide = false) => { if (value !== undefined && value !== '') facts.push({ label, value, mono, ...wide ? { wide } : {} }) }
  const priced = (bytes?: number) => bytes === undefined ? undefined : prices ? `${formatBytes(bytes)} (${formatDollars(bytes)})` : formatBytes(bytes)

  push('User', job.user)
  push('Location', job.location)
  push('Statement type', job.statementType)
  push('Creation time', formatTimestamp(job.createdAt))
  push('Start time', formatTimestamp(job.startedAt))
  push('End time', formatTimestamp(job.endedAt))
  const durationMs = job.startedAt !== undefined && job.endedAt !== undefined && job.endedAt >= job.startedAt && job.startedAt >= minWallEpochMs
    ? job.endedAt - job.startedAt
    : elapsedMs
  if (durationMs !== undefined) push('Duration', formatDuration(durationMs))
  push('Bytes processed', job.bytesProcessed === undefined ? undefined : formatBytes(job.bytesProcessed))
  push('Bytes billed', priced(job.bytesBilled))
  if (job.slotMs !== undefined) push('Slot time', `${job.slotMs.toLocaleString('en-US')} ms (${formatSlotTime(job.slotMs)})`)
  if (job.cacheHit !== undefined) push('Cache hit', job.cacheHit ? 'Yes' : 'No')
  push('Job priority', job.priority)
  if (job.useLegacySql !== undefined) push('Use legacy SQL', job.useLegacySql ? 'true (Legacy SQL)' : 'false (GoogleSQL)')
  if (job.maximumBytesBilled !== undefined) push('Maximum Bytes Billed', formatBytes(job.maximumBytesBilled))
  if (job.session) push('Session', 'Active tab session')
  if (job.destination) {
    facts.push({ label: 'Destination table', value: destinationSqlRef(job.destination), mono: true, ...job.destination.temporary ? { lead: 'Temporary table · ' } : {} })
  }
  push('Job ID', qualifiedJobId(job.project, job.jobId, job.location), true, true)
  return facts
}
