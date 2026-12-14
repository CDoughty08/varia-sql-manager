import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import type { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/** One completed BigQuery job candidate for Today's Spend Counter. */
export interface SpendJobInput {
  readonly connectionId: string
  readonly project: string
  readonly jobId: string
  readonly location?: string
  readonly statementType?: string
  readonly bytesBilled?: number
  readonly bytesProcessed?: number
  readonly cacheHit?: boolean
  /** Script child jobs carry a non-empty `parentJobId` and MUST be ignored so scripts are never double-counted 2x. */
  readonly parentJobId?: string | null
  readonly completedAt?: number
}

export interface SpendJobEntry {
  readonly key: string
  readonly connectionId: string
  readonly project: string
  readonly jobId: string
  readonly location?: string
  readonly statementType?: string
  readonly bytesBilled: number
  readonly cacheHit: boolean
  readonly completedAt: number
}

export interface BigQuerySpendSnapshot {
  /** Local calendar date (`YYYY-MM-DD`) this snapshot tracks. */
  readonly dayKey: string
  readonly totalBytesBilled: number
  readonly jobCount: number
  /** Most recent top-level jobs counted today (newest first, capped for popover readability). */
  readonly recentJobs: readonly SpendJobEntry[]
}

const MAX_RECENT_JOBS = 25

/** Local calendar day key (`YYYY-MM-DD`) for `ms`. */
export function localDayKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear().toString().padStart(4, '0')
  const m = (d.getMonth() + 1).toString().padStart(2, '0')
  const day = d.getDate().toString().padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Formats the status-bar spend chip label (`Today: 24.6 GiB · ~$0.15`, honoring `Bytes only` mode). */
export function formatTodaySpendLabel(totalBytesBilled: number, prices: boolean): string {
  const bytes = formatBytes(totalBytesBilled)
  if (!prices) return `Today: ${bytes}`
  if (totalBytesBilled <= 0) return `Today: ${bytes} · $0.00`
  const dollars = formatDollars(totalBytesBilled)
  const prefixed = dollars.startsWith('<') ? dollars : `~${dollars}`
  return `Today: ${bytes} · ${prefixed}`
}

/**
 * Tracks local-day completed BigQuery spend across the workbench session.
 * Invariants:
 * 1. Accumulates ONLY top-level jobs where `parentJobId == null` (never double-counting multi-statement `SCRIPT` children).
 * 2. Deduplicates strictly by `(connectionId, jobId)`.
 * 3. Automatically rolls over when the local calendar day changes.
 */
export class BigQuerySpendService extends SnapshotStore<BigQuerySpendSnapshot> implements Disposable {
  private dayKey: string
  private readonly jobs = new Map<string, SpendJobEntry>()
  private readonly resetDismissed = new Set<string>()
  private readonly now: () => number
  private readonly stopEvents?: Disposable
  private disposed = false

  constructor(deps?: {
    readonly events?: Pick<EventBus, 'subscribe'>
    readonly connectionForTab?: (tabId: string) => string | undefined
    readonly now?: () => number
  }) {
    const nowFn = deps?.now ?? (() => Date.now())
    const initialDay = localDayKey(nowFn())
    super({ dayKey: initialDay, totalBytesBilled: 0, jobCount: 0, recentJobs: [] })
    this.now = nowFn
    this.dayKey = initialDay

    if (deps?.events) {
      this.stopEvents = deps.events.subscribe(event => {
        if (event.type !== 'query.finished') return
        const job = event.summary?.job
        if (!job) return
        const connectionId = deps.connectionForTab?.(event.tabId) ?? job.project
        this.recordJob({
          connectionId,
          project: job.project,
          jobId: job.jobId,
          location: job.location,
          statementType: job.statementType,
          bytesBilled: job.bytesBilled,
          bytesProcessed: job.bytesProcessed,
          cacheHit: job.cacheHit,
          parentJobId: job.parentJobId,
          completedAt: job.endedAt ?? this.now()
        })
      })
    }
  }

  private ensureCurrentDay(referenceMs = this.now()): boolean {
    const today = localDayKey(referenceMs)
    if (today === this.dayKey) return false
    this.dayKey = today
    this.jobs.clear()
    this.resetDismissed.clear()
    return true
  }

  /**
   * Records a completed BigQuery job into Today's Spend Counter.
   * Returns `true` if counted, or `false` if skipped (script child job, duplicate `(connectionId, jobId)`, wrong day, or reset-dismissed).
   */
  recordJob(input: SpendJobInput): boolean {
    if (this.disposed) return false
    // CRITICAL INVARIANT: Never accumulate script child jobs (parentJobId != null).
    if (input.parentJobId !== undefined && input.parentJobId !== null && input.parentJobId !== '') {
      return false
    }
    if (!input.jobId || !input.connectionId) return false
    const nowMs = this.now()
    const rolled = this.ensureCurrentDay(nowMs)
    const completedAt = input.completedAt ?? nowMs
    // Only accumulate jobs completed on the current local day.
    if (localDayKey(completedAt) !== this.dayKey) {
      if (rolled) this.publishSnapshot()
      return false
    }

    const key = `${input.connectionId}:${input.jobId}`
    if (this.resetDismissed.has(key)) {
      if (rolled) this.publishSnapshot()
      return false
    }

    const billed = input.bytesBilled !== undefined
      ? Math.max(0, Math.trunc(input.bytesBilled))
      : input.cacheHit
        ? 0
        : Math.max(0, Math.trunc(input.bytesProcessed ?? 0))

    // Deduplicate strictly by `(connectionId, jobId)`: if already recorded, ignore duplicate delivery.
    if (this.jobs.has(key)) {
      if (rolled) this.publishSnapshot()
      return false
    }

    this.jobs.set(key, {
      key,
      connectionId: input.connectionId,
      project: input.project,
      jobId: input.jobId,
      ...input.location ? { location: input.location } : {},
      ...input.statementType ? { statementType: input.statementType } : {},
      bytesBilled: billed,
      cacheHit: Boolean(input.cacheHit),
      completedAt
    })
    this.publishSnapshot()
    return true
  }

  /** Resets today's accumulated counter to zero while remembering already-seen keys so they are not double-counted later today. */
  resetToday(): void {
    if (this.disposed) return
    this.ensureCurrentDay()
    for (const key of this.jobs.keys()) this.resetDismissed.add(key)
    this.jobs.clear()
    this.publishSnapshot()
  }

  /** Checks for local midnight rollover and returns the current snapshot. */
  refreshDay(): BigQuerySpendSnapshot {
    if (!this.disposed && this.ensureCurrentDay()) this.publishSnapshot()
    return this.getSnapshot()
  }

  private publishSnapshot(): void {
    let totalBytesBilled = 0
    for (const entry of this.jobs.values()) totalBytesBilled += entry.bytesBilled
    const recentJobs = [...this.jobs.values()]
      .sort((a, b) => b.completedAt - a.completedAt || b.jobId.localeCompare(a.jobId))
      .slice(0, MAX_RECENT_JOBS)
    this.publish({
      dayKey: this.dayKey,
      totalBytesBilled,
      jobCount: this.jobs.size,
      recentJobs
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopEvents?.dispose()
    this.jobs.clear()
    this.resetDismissed.clear()
    this.clearListeners()
  }
}
