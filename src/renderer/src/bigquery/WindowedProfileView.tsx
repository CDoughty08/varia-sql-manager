// Opt-in push-down column profiling view for windowed BigQuery results (docs/bigquery.md):
// Step 1 runs a debounced (350 ms), cancellable free dryRun estimate (`bigquery.windowedProfile`, dryRun: true) showing
// bytes processed, estimated cost, the 32-column cap, and any complex columns restricted to NULL counts.
// Step 2 executes the billed push-down aggregate query only after explicit user confirmation ("Run Profile"),
// pinned to `approvedMaxBytesBilled`, cancellable via Stop or result release/re-execute/tab close (never on pane hide),
// cached outside the view across pane switches and narrowing column selections, and recorded in Today's Spend.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import {
  bigQueryWindowedProfileLimits,
  computeApprovedMaxBytesBilled,
  type BigQueryWindowedColumnProfile,
  type BigQueryWindowedProfileResult
} from '../../../shared/bigquery/windowed-profile'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { formatCount, plural } from '../results/status'
import type { SpendJobInput } from './BigQuerySpendService'
import {
  clearInFlightWindowedProfile, clearWindowedProfileCache, getInFlightWindowedProfile, hasInFlightWindowedProfile,
  hasMountedWindowedProfile, hasMountedWindowedProfileOutside, markInFlightWindowedProfileStopping,
  readWindowedProfileCache, releaseWindowedProfiles, setInFlightWindowedProfile, subscribeWindowedProfileInFlight,
  windowedProfileCacheKey, writeWindowedProfileCache,
  type InFlightWindowedProfile, type WindowedProfileCacheEntry
} from './WindowedProfileCache'

export { clearWindowedProfileCache, releaseWindowedProfiles, type WindowedProfileCacheEntry }

function coversColumns(covered: readonly number[], requested: readonly number[]): boolean {
  if (requested.length === 0) return false
  const set = new Set(covered)
  return requested.every(c => set.has(c))
}

export interface WindowedProfileViewProps {
  readonly connectionId?: string
  readonly project?: string
  readonly resultId: number
  readonly generation: number
  readonly columns: readonly number[]
  readonly totalRows?: number
  readonly keptRows?: number
  readonly timeoutSeconds?: number
  readonly prices: boolean
  readonly onPickColumn: (column: number) => void
  readonly onBilledJob?: (job: SpendJobInput) => void
  readonly dryRunDebounceMs?: number
  readonly initialEstimate?: BigQueryWindowedProfileResult
  readonly initialResult?: BigQueryWindowedProfileResult
  readonly api?: Partial<Pick<VariaApi, 'bigQueryWindowedProfile' | 'cancelBigQueryWindowedProfile'>>
}

export default function WindowedProfileView({
  connectionId,
  project: projectProp,
  resultId,
  generation,
  columns,
  totalRows,
  keptRows,
  timeoutSeconds,
  prices,
  onPickColumn,
  onBilledJob,
  dryRunDebounceMs = 350,
  initialEstimate,
  initialResult,
  api: apiOverride
}: WindowedProfileViewProps) {
  const workbench = useOptionalWorkbench()
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)
  const resolvedProject = projectProp ?? (() => {
    if (!connectionId) return undefined
    const conn = workbench?.connections?.get(connectionId)
    if (!conn) return undefined
    return conn.options.provider === 'bigquery' ? conn.options.project : conn.server
  })()

  const cacheKey = windowedProfileCacheKey(generation, resultId)
  const omittedPastCap = Math.max(0, columns.length - bigQueryWindowedProfileLimits.maxColumns)
  const cappedKey = columns.slice(0, bigQueryWindowedProfileLimits.maxColumns).join(',')
  const cappedColumns = useMemo(() => (cappedKey ? cappedKey.split(',').map(Number) : []), [cappedKey])
  const cardHintId = useId()

  const cached = readWindowedProfileCache(cacheKey)
  const initialCachedResult = cached?.result && coversColumns(cached.result.columns, cappedColumns)
    ? cached.result.value
    : undefined
  const initialCachedEstimate = cached?.estimate && cached.estimate.columnsKey === cappedKey
    ? cached.estimate.value
    : undefined

  const initialCachedError = !initialCachedResult && cached?.error?.columnsKey === cappedKey
    ? cached.error.message
    : undefined

  const [estimate, setEstimate] = useState<BigQueryWindowedProfileResult | undefined>(initialEstimate ?? initialCachedEstimate)
  const [estimating, setEstimating] = useState(!initialEstimate && !initialResult && !initialCachedResult && !initialCachedEstimate && Boolean(connectionId && cappedColumns.length > 0))
  const [result, setResult] = useState<BigQueryWindowedProfileResult | undefined>(initialResult ?? initialCachedResult)
  const [billedRunning, setBilledRunning] = useState(() => hasInFlightWindowedProfile(cacheKey))
  const [stopping, setStopping] = useState(() => Boolean(getInFlightWindowedProfile(cacheKey)?.stopping))
  const [error, setError] = useState<string | undefined>(initialCachedError)
  const [reestimateTick, setReestimateTick] = useState(0)

  const mountedRef = useRef(true)
  const cappedColumnsRef = useRef(cappedColumns)
  cappedColumnsRef.current = cappedColumns
  const cappedKeyRef = useRef(cappedKey)
  cappedKeyRef.current = cappedKey
  const hasInitialFixtureRef = useRef(Boolean(initialEstimate || initialResult))
  hasInitialFixtureRef.current = Boolean(initialEstimate || initialResult)
  const lastHandledTickRef = useRef(0)
  const dryRunSeqRef = useRef(0)
  const dryRunTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const activeDryRunIdRef = useRef<string | undefined>(undefined)
  const cardEls = useRef(new Map<number, HTMLElement>())
  const [focusedCol, setFocusedCol] = useState<number | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    const syncInFlight = () => {
      if (!mountedRef.current) return
      const entry = getInFlightWindowedProfile(cacheKey)
      const active = entry !== undefined
      setBilledRunning(active)
      setStopping(Boolean(entry?.stopping))
      if (!active && !hasInitialFixtureRef.current) {
        const latest = readWindowedProfileCache(cacheKey)
        if (latest?.result && coversColumns(latest.result.columns, cappedColumnsRef.current)) {
          setResult(latest.result.value)
          setError(undefined)
        } else if (latest?.error && latest.error.columnsKey === cappedKeyRef.current) {
          setError(latest.error.message)
        }
      }
    }
    const unsubscribe = subscribeWindowedProfileInFlight(cacheKey, () => cappedKeyRef.current, syncInFlight)
    // Re-read immediately after subscribing to close any render-to-effect tear or cacheKey transition.
    syncInFlight()
    return () => {
      mountedRef.current = false
      unsubscribe()
      if (dryRunTimerRef.current !== undefined) {
        clearTimeout(dryRunTimerRef.current)
        dryRunTimerRef.current = undefined
      }
      // Cancel only pending free dry runs on unmount; an in-flight billed profile survives pane switches and
      // is cancelled only on explicit Stop, result release/re-execute, or tab close.
      if (activeDryRunIdRef.current) {
        const dryRunId = activeDryRunIdRef.current
        activeDryRunIdRef.current = undefined
        if (api?.cancelBigQueryWindowedProfile) {
          void api.cancelBigQueryWindowedProfile([dryRunId]).catch(() => {})
        }
      }
    }
  }, [api, cacheKey])

  // Step 1: Reuse cached paid result when requested columns are a subset; otherwise run a debounced, cancellable dryRun.
  useEffect(() => {
    const seq = ++dryRunSeqRef.current
    const forceReestimate = reestimateTick !== lastHandledTickRef.current
    lastHandledTickRef.current = reestimateTick
    if (dryRunTimerRef.current !== undefined) {
      clearTimeout(dryRunTimerRef.current)
      dryRunTimerRef.current = undefined
    }
    if (activeDryRunIdRef.current) {
      const staleId = activeDryRunIdRef.current
      activeDryRunIdRef.current = undefined
      void api?.cancelBigQueryWindowedProfile?.([staleId]).catch(() => {})
    }

    if (initialEstimate || initialResult) {
      setEstimate(initialEstimate)
      setResult(initialResult)
      setEstimating(false)
      setError(undefined)
      return
    }

    const latest = readWindowedProfileCache(cacheKey)
    if (!forceReestimate && latest?.result && coversColumns(latest.result.columns, cappedColumns)) {
      setResult(latest.result.value)
      if (latest.estimate?.columnsKey === cappedKey) setEstimate(latest.estimate.value)
      setEstimating(false)
      setError(undefined)
      return
    }

    if (!forceReestimate && latest?.estimate && latest.estimate.columnsKey === cappedKey) {
      setResult(undefined)
      setEstimate(latest.estimate.value)
      setEstimating(false)
      setError(latest.error?.columnsKey === cappedKey ? latest.error.message : undefined)
      return
    }

    setResult(undefined)
    setEstimate(undefined)
    setError(undefined)
    if (!connectionId || !api?.bigQueryWindowedProfile || cappedColumns.length === 0) {
      setEstimating(false)
      return
    }

    setEstimating(true)
    const runDryRun = () => {
      dryRunTimerRef.current = undefined
      if (seq !== dryRunSeqRef.current || !mountedRef.current) return
      const requestId = crypto.randomUUID()
      activeDryRunIdRef.current = requestId
      void api.bigQueryWindowedProfile!({
        connectionId,
        requestId,
        resultId,
        generation,
        columns: cappedColumns,
        dryRun: true
      }).then(res => {
        if (activeDryRunIdRef.current === requestId) activeDryRunIdRef.current = undefined
        if (seq !== dryRunSeqRef.current || !mountedRef.current) return
        setEstimating(false)
        if (!res.ok) {
          setError(res.error)
          return
        }
        writeWindowedProfileCache(cacheKey, { estimate: { columnsKey: cappedKey, value: res.value }, error: undefined })
        setEstimate(res.value)
      }, (err: unknown) => {
        if (activeDryRunIdRef.current === requestId) activeDryRunIdRef.current = undefined
        if (seq !== dryRunSeqRef.current || !mountedRef.current) return
        setEstimating(false)
        setError(err instanceof Error ? err.message : 'The profile could not be estimated.')
      })
    }

    if (dryRunDebounceMs <= 0) {
      runDryRun()
    } else {
      dryRunTimerRef.current = setTimeout(runDryRun, dryRunDebounceMs)
    }

    return () => {
      dryRunSeqRef.current++
      if (dryRunTimerRef.current !== undefined) {
        clearTimeout(dryRunTimerRef.current)
        dryRunTimerRef.current = undefined
      }
      if (activeDryRunIdRef.current) {
        const staleId = activeDryRunIdRef.current
        activeDryRunIdRef.current = undefined
        void api?.cancelBigQueryWindowedProfile?.([staleId]).catch(() => {})
      }
    }
  }, [api, cacheKey, connectionId, resultId, generation, cappedColumns, cappedKey, initialEstimate, initialResult, dryRunDebounceMs, reestimateTick])

  // Step 2: Explicit opt-in billed execution, pinned to the dry-run estimate's approvedMaxBytesBilled.
  // The panel's explicit "Run Profile" click with the visible byte/cost estimate is the user's opt-in cost approval.
  const runProfile = useCallback(async () => {
    if (!connectionId || !api?.bigQueryWindowedProfile || !estimate || cappedColumns.length === 0 || billedRunning || hasInFlightWindowedProfile(cacheKey)) return
    const runColumns = [...cappedColumns]
    const runColumnsKey = cappedKey
    const requestId = crypto.randomUUID()
    const approvedMaxBytesBilled = computeApprovedMaxBytesBilled(estimate.bytesProcessed)
    const cancelFn = api.cancelBigQueryWindowedProfile
      ? (ids: readonly string[]) => api.cancelBigQueryWindowedProfile!(ids)
      : undefined
    const flightEntry: InFlightWindowedProfile = { requestId, cancel: cancelFn }
    setInFlightWindowedProfile(cacheKey, flightEntry)
    writeWindowedProfileCache(cacheKey, { error: undefined })
    setBilledRunning(true)
    setStopping(false)
    setError(undefined)
    let failureMessage: string | undefined
    try {
      const res = await api.bigQueryWindowedProfile({
        connectionId,
        requestId,
        resultId,
        generation,
        columns: runColumns,
        dryRun: false,
        approvedMaxBytesBilled,
        ...timeoutSeconds !== undefined ? { timeoutSeconds } : {}
      })
      if (res.ok && !res.value.dryRun) {
        if (!flightEntry.released) {
          writeWindowedProfileCache(cacheKey, { result: { columns: runColumns, value: res.value }, error: undefined })
        }
        if (res.value.jobId && resolvedProject) {
          const spendInput: SpendJobInput = {
            connectionId,
            project: resolvedProject,
            jobId: res.value.jobId,
            ...res.value.location ? { location: res.value.location } : {},
            statementType: 'SELECT',
            bytesBilled: res.value.bytesBilled,
            bytesProcessed: res.value.bytesProcessed,
            cacheHit: res.value.cacheHit
          }
          if (onBilledJob) onBilledJob(spendInput)
          else workbench?.bigQuerySpend?.recordJob(spendInput)
        }
        if (mountedRef.current && coversColumns(runColumns, cappedColumnsRef.current)) {
          setResult(res.value)
        } else if (!flightEntry.released && hasMountedWindowedProfileOutside(cacheKey, runColumns)) {
          workbench?.notifications?.notify({
            severity: 'info',
            message: `Column profile for ${runColumns.length} ${plural(runColumns.length, 'column')} finished — re-select those columns to view it.`
          })
        }
      } else if (!res.ok) {
        failureMessage = res.error
      }
    } catch (err) {
      failureMessage = err instanceof Error ? err.message : 'The profile could not be read.'
    } finally {
      if (failureMessage !== undefined && !flightEntry.released) {
        writeWindowedProfileCache(cacheKey, { error: { columnsKey: runColumnsKey, message: failureMessage } })
        if (mountedRef.current && cappedKeyRef.current === runColumnsKey) {
          setError(failureMessage)
        } else if (!hasMountedWindowedProfile(cacheKey, runColumnsKey)) {
          const isCancelled = /cancel/i.test(failureMessage)
          workbench?.notifications?.notify({
            severity: isCancelled ? 'warning' : 'error',
            message: isCancelled
              ? `Column profile canceled: ${failureMessage}`
              : `Column profile failed: ${failureMessage}`
          })
        }
      }
      clearInFlightWindowedProfile(cacheKey, requestId)
      if (mountedRef.current) {
        setBilledRunning(false)
        setStopping(false)
      }
    }
  }, [api, billedRunning, cacheKey, cappedColumns, cappedKey, connectionId, estimate, generation, onBilledJob, resolvedProject, resultId, timeoutSeconds, workbench?.bigQuerySpend, workbench?.notifications])

  const stopProfile = useCallback(() => {
    if (!api?.cancelBigQueryWindowedProfile) return
    const requestId = markInFlightWindowedProfileStopping(cacheKey)
    if (!requestId) return
    setStopping(true)
    void api.cancelBigQueryWindowedProfile([requestId]).catch(() => {})
  }, [api, cacheKey])

  // Re-run always re-estimates first so the user sees the fresh cost/bytes bound before running a billed query.
  const handleRerun = useCallback(() => {
    if (billedRunning || hasInFlightWindowedProfile(cacheKey)) return
    writeWindowedProfileCache(cacheKey, { result: undefined, estimate: undefined, error: undefined })
    setResult(undefined)
    setEstimate(undefined)
    setError(undefined)
    setReestimateTick(n => n + 1)
  }, [billedRunning, cacheKey])

  // Client-side filter of cached paid result when the selected column set narrows.
  const visibleProfiles = useMemo((): readonly BigQueryWindowedColumnProfile[] => {
    if (!result?.columns || result.columns.length === 0) return []
    const byCol = new Map(result.columns.map(c => [c.column, c]))
    const filtered = cappedColumns.map(idx => byCol.get(idx)).filter((c): c is BigQueryWindowedColumnProfile => c !== undefined)
    return filtered.length > 0 ? filtered : result.columns
  }, [result, cappedColumns])

  const tabStop = visibleProfiles.some(c => c.column === focusedCol)
    ? focusedCol
    : visibleProfiles[0]?.column

  const cardKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>('.profile-card[data-column]')
    if (!card || event.altKey || event.ctrlKey || event.metaKey) return
    const order = visibleProfiles.map(c => cardEls.current.get(c.column)).filter((el): el is HTMLElement => !!el)
    const at = order.indexOf(card)
    const to = event.key === 'ArrowDown' ? at + 1
      : event.key === 'ArrowUp' ? at - 1
        : event.key === 'Home' ? 0
          : event.key === 'End' ? order.length - 1
            : undefined
    if (to !== undefined) {
      event.preventDefault()
      const next = order[Math.max(0, Math.min(order.length - 1, to))]
      if (next) {
        setFocusedCol(Number(next.dataset.column))
        next.focus()
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onPickColumn(Number(card.dataset.column))
    }
  }

  const bytesLabel = (bytes: number) => prices ? `${formatBytes(bytes)} (${formatDollars(bytes)})` : formatBytes(bytes)
  const effectiveTotalRows = result?.totalRows ?? totalRows
  const showsFullTableNote = effectiveTotalRows !== undefined && keptRows !== undefined && keptRows < effectiveTotalRows

  const renderCard = (col: BigQueryWindowedColumnProfile, rowCount: number) => {
    const nullPct = rowCount > 0 ? `${((col.nullCount / rowCount) * 100).toFixed(1)}%` : '0%'
    return <section key={col.column} ref={el => { if (el) cardEls.current.set(col.column, el); else cardEls.current.delete(col.column) }}
      className="profile-card" data-column={col.column} tabIndex={col.column === tabStop ? 0 : -1} aria-label={col.name} aria-describedby={cardHintId}
      onFocus={() => setFocusedCol(col.column)}
      onClick={() => onPickColumn(col.column)}>
      <div className="profile-card-title"><b>{col.name}</b><span className="profile-type" title={col.type}>{col.type}</span></div>
      <dl className="profile-figures">
        <div><dt>Non-null</dt><dd>{formatCount(col.nonNullCount)}</dd></div>
        <div><dt>Nulls</dt><dd>{`${formatCount(col.nullCount)} (${nullPct})`}</dd></div>
        {col.distinctApprox !== undefined && <div><dt>Approx. distinct</dt><dd>{formatCount(col.distinctApprox)}</dd></div>}
        {col.min !== undefined && <div><dt>Min</dt><dd title={col.min}>{col.min}</dd></div>}
        {col.max !== undefined && <div><dt>Max</dt><dd title={col.max}>{col.max}</dd></div>}
      </dl>
      {col.statsSkippedReason && <div className="bq-profile-skipped-note">{col.statsSkippedReason}</div>}
    </section>
  }

  return <div className="bq-windowed-profile" data-testid="bq-windowed-profile">
    <div className="bq-windowed-profile-banner">
      <div className="bq-windowed-profile-title">
        <Icon name="bigquery" />
        <strong>Profile in BigQuery</strong>
      </div>
      <p className="bq-windowed-profile-desc">
        The rows stay in BigQuery. Profiling runs a billed query over the whole result (at most {bigQueryWindowedProfileLimits.maxColumns} columns).
        {showsFullTableNote && ` It covers all ${formatCount(effectiveTotalRows!)} rows (the grid shows ${formatCount(keptRows!)}).`}
      </p>

      {!connectionId && (
        <div className="bq-windowed-profile-status">Reconnect this tab to BigQuery to profile its columns.</div>
      )}

      {estimating && <div className="bq-windowed-profile-status">Estimating bytes processed (free dry run)…</div>}

      <span className="visually-hidden" role="status">{billedRunning ? 'Running the profile query…' : ''}</span>

      {billedRunning && (!estimate || !!result) && (
        <div className="bq-profile-actions">
          <button type="button" className="profile-strip-action" disabled={stopping} onClick={stopProfile}>
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      )}

      {estimate && !result && (
        <div className="bq-windowed-profile-estimate">
          <div className="bq-windowed-profile-cost">
            <span>Estimated scan: <strong>{bytesLabel(estimate.bytesProcessed)}</strong>{estimate.faked ? ' (emulator)' : ''}</span>
            <span>Columns: <strong>{estimate.profiledColumns}</strong>{omittedPastCap > 0 ? ` (+${omittedPastCap} beyond cap)` : ''}</span>
          </div>
          {estimate.skippedStatsColumns.length > 0 && (
            <div className="bq-profile-skipped-note">
              Complex columns ({estimate.skippedStatsColumns.slice(0, 6).join(', ')}{estimate.skippedStatsColumns.length > 6 ? '…' : ''}): NULL count only (MIN/MAX/APPROX_COUNT_DISTINCT skipped).
            </div>
          )}
          <div className="bq-profile-actions">
            <button type="button" className="bq-profile-run-btn" disabled={billedRunning ? stopping : !connectionId} onKeyDown={event => {
              // A held Enter clicks again at every repeat (Space clicks once, as it is let go); only its first press counts.
              if (event.repeat && event.key === 'Enter') event.preventDefault()
            }} onClick={event => {
              // Run Profile and Stop are one button: the second press of a double-click is not a press of what it turned into.
              if (event.detail > 1) return
              if (billedRunning) stopProfile(); else void runProfile()
            }}>
              {billedRunning ? (stopping ? 'Stopping…' : 'Stop') : 'Run Profile'}
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="bq-windowed-profile-summary">
          <span>
            {result.totalRows !== undefined ? `${formatCount(result.totalRows)} ${plural(result.totalRows, 'row')} · ` : ''}
            Scanned {formatBytes(result.bytesProcessed)}
            {result.bytesBilled !== undefined && ` · Billed ${bytesLabel(result.bytesBilled)}`}
            {' · '}{visibleProfiles.length} {plural(visibleProfiles.length, 'column')}
            {omittedPastCap > 0 ? ` (${omittedPastCap} omitted past cap)` : ''}
          </span>
          <button type="button" className="profile-strip-action" disabled={billedRunning || !connectionId} onClick={handleRerun}>Re-run</button>
        </div>
      )}

      {error && <div className="profile-note error" role="alert">{error}</div>}
    </div>

    {visibleProfiles.length > 0 && (
      <div className="profile-cards" onKeyDown={cardKeys}>
        {visibleProfiles.map(col => renderCard(col, result?.totalRows ?? 0))}
      </div>
    )}
    <span id={cardHintId} hidden>Enter selects this column in the grid.</span>
  </div>
}
