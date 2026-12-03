import { formatBytes, formatDollars, formatSlotTime } from '../../../shared/bigquery/cost'
import { qualifiedJobId } from '../../../shared/bigquery/history'
import { bigQueryPath } from '../../../shared/bigquery/names'
import { jobLimits } from '../../../shared/bigquery/jobs'
import type { BigQueryDestinationTable, BigQueryJobSummary } from '../../../shared/contracts'
import { formatDuration } from './status'

/** Earliest real-world epoch ms (2000-01-01 UTC) treated as a wall-clock timestamp; synthetic test stubs like `1` are ignored. */
const minWallEpochMs = 946_684_800_000

/** Backtick-quoted GoogleSQL reference for a destination table: `` `project.dataset.table` ``. */
export function destinationSqlRef(destination: BigQueryDestinationTable): string {
  return bigQueryPath(destination.project, destination.dataset, destination.table)
}

/** Middle-ellipsizes long anonymous BigQuery hashes while leaving readable names intact. */
export function abbreviateSegment(value: string, max = 18): string {
  if (value.length <= max) return value
  const head = Math.max(4, Math.ceil((max - 1) * 0.55))
  const tail = Math.max(4, max - 1 - head)
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

/** Compact display of `project.dataset.table` for inline and narrow spaces (full SQL ref stays in tooltip/copy). */
export function shortDestinationDisplay(destination: BigQueryDestinationTable): string {
  return `${destination.project}.${abbreviateSegment(destination.dataset, 16)}.${abbreviateSegment(destination.table, 18)}`
}

/** Ready-to-run GoogleSQL SELECT statement targeting a job's destination or temporary result table. */
export function destinationQuerySql(destination: BigQueryDestinationTable, job: Pick<BigQueryJobSummary, 'project' | 'jobId' | 'location'>, label?: string): string {
  const kind = destination.temporary ? 'Temporary result table' : 'Destination table'
  const qualifier = label ? ` (${label})` : ''
  const id = qualifiedJobId(job.project, job.jobId, job.location)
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
  const expiryText = new Date(expiresAt).toLocaleString()
  if (remaining <= 0) {
    const agoMinutes = Math.max(1, Math.round(-remaining / 60_000))
    const ago = agoMinutes < 60 ? `${agoMinutes}m ago` : `${Math.round(agoMinutes / 60)}h ago`
    return {
      label: `Expired ${ago}`,
      expired: true,
      title: `BigQuery keeps anonymous temporary result tables for about 24 hours (expired around ${expiryText}).`
    }
  }
  const totalMinutes = Math.max(1, Math.floor(remaining / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const span = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
  return {
    label: job.cacheHit ? `~${span} (cached)` : `Expires in ~${span}`,
    expired: false,
    title: job.cacheHit
      ? `Cached temporary result table (around ${expiryText}; cached results may expire sooner if underlying tables change).`
      : `BigQuery keeps anonymous temporary result tables for about 24 hours (around ${expiryText}).`
  }
}

export interface JobDetailFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}

const formatTimestamp = (ms?: number): string | undefined => ms !== undefined && ms >= minWallEpochMs ? new Date(ms).toLocaleString() : undefined

/** Structured Job Information facts (BigQuery Console parity) derived from the finished `BigQueryJobSummary`. */
export function jobDetailFacts(job: BigQueryJobSummary, prices: boolean, elapsedMs?: number): JobDetailFact[] {
  const facts: JobDetailFact[] = []
  const push = (label: string, value: string | undefined, mono = false) => { if (value !== undefined && value !== '') facts.push({ label, value, mono }) }
  const priced = (bytes?: number) => bytes === undefined ? undefined : prices ? `${formatBytes(bytes)} (${formatDollars(bytes)})` : formatBytes(bytes)

  push('Job ID', qualifiedJobId(job.project, job.jobId, job.location), true)
  push('User', job.user)
  push('Location', job.location)
  push('Statement type', job.statementType, true)
  push('Creation time', formatTimestamp(job.createdAt))
  push('Start time', formatTimestamp(job.startedAt))
  push('End time', formatTimestamp(job.endedAt))
  const durationMs = job.startedAt !== undefined && job.endedAt !== undefined && job.endedAt >= job.startedAt && job.startedAt >= minWallEpochMs
    ? job.endedAt - job.startedAt
    : elapsedMs
  if (durationMs !== undefined) push('Duration', formatDuration(durationMs), true)
  push('Bytes processed', job.bytesProcessed === undefined ? undefined : formatBytes(job.bytesProcessed), true)
  push('Bytes billed', priced(job.bytesBilled), true)
  if (job.slotMs !== undefined) push('Slot time', `${job.slotMs.toLocaleString('en-US')} ms (${formatSlotTime(job.slotMs)})`, true)
  if (job.cacheHit !== undefined) push('Cache hit', job.cacheHit ? 'Yes' : 'No')
  push('Job priority', job.priority, true)
  push('Use legacy SQL', 'false (GoogleSQL)')
  if (job.maximumBytesBilled !== undefined) push('Maximum bytes billed', formatBytes(job.maximumBytesBilled), true)
  if (job.session) push('Session', 'Active tab session')
  if (job.destination) {
    push('Destination table', `${job.destination.temporary ? 'Temporary table · ' : ''}${destinationSqlRef(job.destination)}`, true)
  }
  return facts
}
