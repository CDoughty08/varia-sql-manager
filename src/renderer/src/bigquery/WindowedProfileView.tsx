// Opt-in push-down column profiling view for windowed BigQuery results (docs/bigquery.md):
// Step 1 runs a free dryRun estimate (`bigquery.windowedProfile`, dryRun: true) showing bytes processed, estimated cost,
// the 32-column cap, and any complex columns (ARRAY/STRUCT/JSON/GEOGRAPHY) restricted to NULL counts.
// Step 2 executes the push-down aggregate query only after explicit user confirmation ("Run Push-Down Profile").
import { useCallback, useEffect, useRef, useState } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import {
  bigQueryWindowedProfileLimits,
  type BigQueryWindowedColumnProfile, type BigQueryWindowedProfileResult
} from '../../../shared/bigquery/windowed-profile'
import Icon from '../Icon'
import { formatCount, plural } from '../results/status'

export interface WindowedProfileViewProps {
  readonly connectionId?: string
  readonly resultId: number
  readonly generation: number
  readonly columns: readonly number[]
  readonly prices: boolean
  readonly onPickColumn: (column: number) => void
  readonly initialEstimate?: BigQueryWindowedProfileResult
  readonly initialResult?: BigQueryWindowedProfileResult
  readonly api?: Partial<Pick<VariaApi, 'bigQueryWindowedProfile'>>
}

export default function WindowedProfileView({
  connectionId,
  resultId,
  generation,
  columns,
  prices,
  onPickColumn,
  initialEstimate,
  initialResult,
  api: apiOverride
}: WindowedProfileViewProps) {
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)

  const cappedColumns = columns.slice(0, bigQueryWindowedProfileLimits.maxColumns)
  const omittedPastCap = Math.max(0, columns.length - cappedColumns.length)
  const cappedKey = cappedColumns.join(',')

  const [estimate, setEstimate] = useState<BigQueryWindowedProfileResult | undefined>(initialEstimate)
  const [estimating, setEstimating] = useState(!initialEstimate && !initialResult)
  const [result, setResult] = useState<BigQueryWindowedProfileResult | undefined>(initialResult)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const requestSeqRef = useRef(0)

  // Step 1: Free dryRun estimate on mount / when result or column selection changes.
  useEffect(() => {
    const seq = ++requestSeqRef.current
    if (initialEstimate || initialResult) {
      setEstimate(initialEstimate)
      setResult(initialResult)
      setEstimating(false)
      setRunning(false)
      setError(undefined)
      return
    }
    setEstimate(undefined)
    setResult(undefined)
    setRunning(false)
    setError(undefined)
    if (!connectionId || !api?.bigQueryWindowedProfile || cappedColumns.length === 0) {
      setEstimating(false)
      return
    }
    setEstimating(true)
    void api.bigQueryWindowedProfile({
      connectionId,
      resultId,
      generation,
      columns: cappedColumns,
      dryRun: true
    }).then(res => {
      if (seq !== requestSeqRef.current) return
      setEstimating(false)
      if (!res.ok) {
        setError(res.error)
        return
      }
      setEstimate(res.value)
    }, (err: unknown) => {
      if (seq !== requestSeqRef.current) return
      setEstimating(false)
      setError(err instanceof Error ? err.message : 'Failed to estimate push-down profile cost.')
    })
    return () => { requestSeqRef.current++ }
  }, [api, connectionId, resultId, generation, cappedKey, initialEstimate, initialResult])

  // Step 2: Explicit opt-in execution.
  const runProfile = useCallback(async () => {
    if (!connectionId || !api?.bigQueryWindowedProfile || cappedColumns.length === 0 || running) return
    const seq = ++requestSeqRef.current
    setRunning(true)
    setError(undefined)
    try {
      const res = await api.bigQueryWindowedProfile({
        connectionId,
        resultId,
        generation,
        columns: cappedColumns,
        dryRun: false
      })
      if (seq !== requestSeqRef.current) return
      if (!res.ok) {
        setError(res.error)
        setRunning(false)
        return
      }
      setResult(res.value)
      setRunning(false)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : 'Push-down profile failed.')
      setRunning(false)
    }
  }, [api, connectionId, resultId, generation, cappedKey, running])

  const bytesLabel = (bytes: number) => prices ? `${formatBytes(bytes)} (${formatDollars(bytes)})` : formatBytes(bytes)

  const renderCard = (col: BigQueryWindowedColumnProfile, totalRows: number) => {
    const nullPct = totalRows > 0 ? `${((col.nullCount / totalRows) * 100).toFixed(1)}%` : '0%'
    return <section key={col.column} className="profile-card" data-column={col.column} tabIndex={0} aria-label={col.name}
      onClick={() => onPickColumn(col.column)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPickColumn(col.column) } }}>
      <div className="profile-card-title"><b>{col.name}</b><span>{col.type}</span></div>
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
        <strong>Windowed BigQuery Result — Push-Down Profile</strong>
      </div>
      <p className="bq-windowed-profile-desc">
        Rows remain in BigQuery. Push-down profiling runs a single aggregate query over the unexpired result table (capped at {bigQueryWindowedProfileLimits.maxColumns} columns).
      </p>

      {!connectionId && (
        <div className="bq-windowed-profile-status">Reconnect this tab to BigQuery to run push-down column profiling.</div>
      )}

      {estimating && <div className="bq-windowed-profile-status">Estimating bytes processed (free dry run)…</div>}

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
          <button type="button" className="bq-profile-run-btn" disabled={running || !connectionId} onClick={() => void runProfile()}>
            {running ? 'Running Push-Down Profile…' : 'Run Push-Down Profile'}
          </button>
        </div>
      )}

      {result && (
        <div className="bq-windowed-profile-summary">
          <span>
            {result.totalRows !== undefined ? `${formatCount(result.totalRows)} ${plural(result.totalRows, 'row')} · ` : ''}
            Scanned {bytesLabel(result.bytesBilled ?? result.bytesProcessed)} · {result.profiledColumns} {plural(result.profiledColumns, 'column')}
            {omittedPastCap > 0 ? ` (${omittedPastCap} omitted past cap)` : ''}
          </span>
          <button type="button" className="profile-strip-action" disabled={running || !connectionId} onClick={() => void runProfile()}>Re-run</button>
        </div>
      )}

      {error && <div className="profile-note error" role="alert">{error}</div>}
    </div>

    {result?.columns && result.columns.length > 0 && (
      <div className="profile-cards">
        {result.columns.map(col => renderCard(col, result.totalRows ?? 0))}
      </div>
    )}
  </div>
}
