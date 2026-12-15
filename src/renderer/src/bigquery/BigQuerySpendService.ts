import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import type { BigQueryJobSummary, QueryMultiResult, QueryResult } from '../../../shared/contracts'
import type { EventBus } from '../core/events'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/** One completed BigQuery job candidate for Today's Spend Counter. */
export interface SpendJobInput {
  readonly connectionId?: string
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
  readonly connectionId?: string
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
const MAX_SEEN_KEYS = 10_000
/** Maximum forward clock skew (BigQuery server endedAt ahead of local clock) still recorded into the current local day. */
const MAX_FORWARD_SKEW_MS = 5 * 60_000

/** Local calendar day key (`YYYY-MM-DD`) for `ms`. */
export function localDayKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear().toString().padStart(4, '0')
  const m = (d.getMonth() + 1).toString().padStart(2, '0')
  const day = d.getDate().toString().padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Milliseconds until the next local calendar midnight (+250 ms buffer), capped for `setTimeout`. */
function msUntilNextLocalMidnight(nowMs: number): number {
  const d = new Date(nowMs)
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 250).getTime()
  return Math.max(1_000, Math.min(2_147_483_647, nextMidnight - nowMs))
}

function addBounded(set: Set<string>, key: string, max: number): void {
  if (set.has(key)) return
  set.add(key)
  if (set.size > max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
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
 * Tracks local-day completed BigQuery spend across this workbench session.
 * Invariants:
 * 1. Accumulates ONLY terminal top-level jobs started by Varia in this session where `parentJobId == null` (never double-counting multi-statement `SCRIPT` children, ignoring non-terminal `detached`/`superseded` stubs, and skipping Job History Open Results, Job History Re-attach, and Hot Exit restore attaches while still counting in-session recoveries with `origin: 'recover'`).
 * 2. Deduplicates strictly by BigQuery job identity (`${project.toLowerCase()}:${jobId}`) with bounded memory (`MAX_SEEN_KEYS`), so reconnects, location omissions, or multiple connection handles never double-count the same job.
 * 3. Uses billed bytes strictly (`cacheHit ? 0 : bytesBilled ?? 0`), never inflating spend from `bytesProcessed`.
 * 4. Counts single-tab executions, multi-target BigQuery executions, remote view/sort/filter/distinct/sample/rerun jobs, and settled cancelled/timed-out/detached jobs once DONE.
 * 5. Automatically rolls over at local midnight and on window focus / visibility changes.
 */
export class BigQuerySpendService extends SnapshotStore<BigQuerySpendSnapshot> implements Disposable {
  private dayKey: string
  private totalBytesBilled = 0
  private jobCount = 0
  private recentJobs: SpendJobEntry[] = []
  private readonly seenKeys = new Set<string>()
  private readonly resetDismissed = new Set<string>()
  private readonly now: () => number
  private readonly stopEvents?: Disposable
  private readonly stopSettled?: () => void
  private midnightTimer?: ReturnType<typeof setTimeout>
  private readonly onFocus?: () => void
  private readonly onVisibility?: () => void
  private disposed = false

  constructor(deps?: {
    readonly events?: Pick<EventBus, 'subscribe'>
    readonly onJobSettled?: (callback: (job: BigQueryJobSummary) => void) => () => void
    readonly connectionForTab?: (tabId: string) => string | undefined
    readonly now?: () => number
    readonly enableTimers?: boolean
  }) {
    const nowFn = deps?.now ?? (() => Date.now())
    const initialDay = localDayKey(nowFn())
    super({ dayKey: initialDay, totalBytesBilled: 0, jobCount: 0, recentJobs: [] })
    this.now = nowFn
    this.dayKey = initialDay

    if (deps?.events) {
      this.stopEvents = deps.events.subscribe(event => {
        if (event.type !== 'query.finished') return
        // Skip non-adopting attaches (Job History > Open Results), Job History Re-attaches (may be Console/bq jobs),
        // and Hot Exit restores (jobs from before startup/reload) so Today's Spend counts only jobs started by Varia in this session
        // (in-session recoveries after BACKEND_LOST / CONNECTION_LOST carry `origin: 'recover'` and ARE counted once).
        if (event.attach && (!event.attach.adopt || event.attach.origin === 'jobHistory' || event.attach.origin === 'restore')) return
        const connectionId = deps.connectionForTab?.(event.tabId)
        if (event.summary) {
          this.recordFromSummary(event.summary, connectionId)
        }
        if (event.multiSummary) {
          this.recordFromMultiSummary(event.multiSummary)
        }
      })
    }

    if (deps?.onJobSettled) {
      this.stopSettled = deps.onJobSettled(job => {
        this.recordSummaryJob(job)
      })
    }

    if (deps?.enableTimers !== false) {
      this.scheduleMidnightRollover()
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        this.onFocus = () => { this.refreshDay() }
        window.addEventListener('focus', this.onFocus)
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        this.onVisibility = () => { if (!document.hidden) this.refreshDay() }
        document.addEventListener('visibilitychange', this.onVisibility)
      }
    }
  }

  /** Records a completed `QueryResult` (from `query.execute`, adopting `query.attach`, or `results.remoteQuery`). */
  recordFromSummary(summary: Pick<QueryResult, 'status' | 'job'>, connectionId?: string): boolean {
    if (!summary.job) return false
    return this.recordSummaryJob(summary.job, summary.status, connectionId)
  }

  /** Records all terminal BigQuery target jobs from a `query.executeMulti` result. */
  recordFromMultiSummary(multiSummary: Pick<QueryMultiResult, 'targets'>): number {
    let recorded = 0
    for (const target of multiSummary.targets) {
      if (target.provider !== 'bigquery' || !target.job) continue
      if (this.recordSummaryJob(target.job, target.status)) recorded++
    }
    return recorded
  }

  /** Records a `BigQueryJobSummary` when terminal (ignoring non-terminal stubs without billing/completion stats). */
  recordSummaryJob(job: BigQueryJobSummary, status?: string, connectionId?: string): boolean {
    if (status === 'detached' || status === 'superseded') return false
    // Require terminal completion/billing metadata so an incomplete cancel/timeout stub never poisons dedup with 0 B.
    if (job.endedAt === undefined && job.bytesBilled === undefined && job.cacheHit === undefined) return false
    return this.recordJob({
      ...connectionId ? { connectionId } : {},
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
  }

  private scheduleMidnightRollover(): void {
    if (this.disposed) return
    if (this.midnightTimer !== undefined) {
      clearTimeout(this.midnightTimer)
      this.midnightTimer = undefined
    }
    const delay = msUntilNextLocalMidnight(this.now())
    const timer = setTimeout(() => {
      if (this.midnightTimer !== timer || this.disposed) return
      this.midnightTimer = undefined
      this.refreshDay()
      this.scheduleMidnightRollover()
    }, delay)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
    this.midnightTimer = timer
  }

  private ensureCurrentDay(referenceMs = this.now()): boolean {
    const today = localDayKey(referenceMs)
    if (today === this.dayKey) return false
    this.dayKey = today
    this.totalBytesBilled = 0
    this.jobCount = 0
    this.recentJobs = []
    this.seenKeys.clear()
    this.resetDismissed.clear()
    return true
  }

  /**
   * Records a completed BigQuery job into Today's Spend Counter.
   * Returns `true` if counted, or `false` if skipped (script child job, duplicate `${project}:${jobId}`, wrong day, or reset-dismissed).
   */
  recordJob(input: SpendJobInput): boolean {
    if (this.disposed) return false
    // CRITICAL INVARIANT: Never accumulate script child jobs (parentJobId != null).
    if (input.parentJobId !== undefined && input.parentJobId !== null && input.parentJobId !== '') {
      return false
    }
    if (!input.jobId || !input.project) return false
    const nowMs = this.now()
    const rolled = this.ensureCurrentDay(nowMs)
    const completedAt = input.completedAt ?? nowMs
    // Only accumulate jobs completed on the current local day, allowing small forward server clock skew across midnight.
    const inCurrentDay = localDayKey(completedAt) === this.dayKey
      || (completedAt > nowMs && completedAt - nowMs <= MAX_FORWARD_SKEW_MS)
    if (!inCurrentDay) {
      if (rolled) this.publishSnapshot()
      return false
    }

    const key = `${input.project.toLowerCase()}:${input.jobId}`
    if (this.resetDismissed.has(key) || this.seenKeys.has(key)) {
      if (rolled) this.publishSnapshot()
      return false
    }

    // Strictly use billed bytes (cache hits bill 0; never fall back to bytesProcessed, which inflates failed/unbilled jobs).
    const billed = input.cacheHit ? 0 : Math.max(0, Math.trunc(input.bytesBilled ?? 0))

    addBounded(this.seenKeys, key, MAX_SEEN_KEYS)
    this.totalBytesBilled += billed
    this.jobCount += 1

    const entry: SpendJobEntry = {
      key,
      ...input.connectionId ? { connectionId: input.connectionId } : {},
      project: input.project,
      jobId: input.jobId,
      ...input.location ? { location: input.location } : {},
      ...input.statementType ? { statementType: input.statementType } : {},
      bytesBilled: billed,
      cacheHit: Boolean(input.cacheHit),
      completedAt
    }
    // Insert into fixed-size newest-first recent list in O(MAX_RECENT_JOBS).
    let insertAt = this.recentJobs.length
    for (let i = 0; i < this.recentJobs.length; i++) {
      const cur = this.recentJobs[i]
      if (entry.completedAt > cur.completedAt || (entry.completedAt === cur.completedAt && entry.jobId.localeCompare(cur.jobId) > 0)) {
        insertAt = i
        break
      }
    }
    if (insertAt < MAX_RECENT_JOBS) {
      this.recentJobs.splice(insertAt, 0, entry)
      if (this.recentJobs.length > MAX_RECENT_JOBS) this.recentJobs.length = MAX_RECENT_JOBS
    }

    this.publishSnapshot()
    return true
  }

  /** Resets today's accumulated counter to zero while remembering already-seen keys so they are not double-counted later today. */
  resetToday(): void {
    if (this.disposed) return
    this.ensureCurrentDay()
    for (const key of this.seenKeys) addBounded(this.resetDismissed, key, MAX_SEEN_KEYS)
    this.seenKeys.clear()
    this.totalBytesBilled = 0
    this.jobCount = 0
    this.recentJobs = []
    this.publishSnapshot()
  }

  /** Checks for local midnight rollover and returns the current snapshot. */
  refreshDay(): BigQuerySpendSnapshot {
    if (!this.disposed && this.ensureCurrentDay()) this.publishSnapshot()
    return this.getSnapshot()
  }

  private publishSnapshot(): void {
    this.publish({
      dayKey: this.dayKey,
      totalBytesBilled: this.totalBytesBilled,
      jobCount: this.jobCount,
      recentJobs: [...this.recentJobs]
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.midnightTimer !== undefined) {
      clearTimeout(this.midnightTimer)
      this.midnightTimer = undefined
    }
    if (this.onFocus && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', this.onFocus)
    }
    if (this.onVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.onVisibility)
    }
    this.stopEvents?.dispose()
    this.stopSettled?.()
    this.seenKeys.clear()
    this.resetDismissed.clear()
    this.recentJobs = []
    this.totalBytesBilled = 0
    this.jobCount = 0
    this.clearListeners()
  }
}
