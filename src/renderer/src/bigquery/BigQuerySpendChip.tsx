import { useState, type PointerEvent } from 'react'
import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import { formatTodaySpendLabel } from './BigQuerySpendService'

const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }

function formatTime(ms: number): string {
  const d = new Date(ms)
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

const EMPTY_SPEND_SNAPSHOT = { dayKey: '', totalBytesBilled: 0, jobCount: 0, recentJobs: [] as const }
const EMPTY_SPEND_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => EMPTY_SPEND_SNAPSHOT
}

/**
 * Zero-shift clickable status-bar chip displaying local-day BigQuery spend (`Today: 24.6 GiB · ~$0.15`, honoring
 * `Bytes only` mode) with a `.state-chip-popover` showing recent top-level jobs, Reset Today, and slot-reservation note.
 */
export default function BigQuerySpendChip({ placement = 'above' }: { readonly placement?: 'above' | 'below' }) {
  const { bigQuerySpend, settings } = useWorkbench()
  const spend = useServiceSnapshot(bigQuerySpend ?? EMPTY_SPEND_STORE)
  const showCost = useServiceSnapshot(settings).values['queryExecution.bigQuery.showCost']
  const prices = showCost !== 'bytes'
  const [open, setOpen] = useState(false)
  if (!bigQuerySpend) return null

  const label = formatTodaySpendLabel(spend.totalBytesBilled, prices)
  const title = `${label} across ${spend.jobCount} top-level BigQuery ${spend.jobCount === 1 ? 'job' : 'jobs'} since Varia started today (${spend.dayKey}; resets on reload). On-demand estimate; $0 on slot reservations.`

  return (
    <StateChipPopover
      open={open}
      onOpenChange={next => {
        if (next) bigQuerySpend.refreshDay()
        setOpen(next)
      }}
      tone="info"
      placement={placement}
      align="end"
      dismissOnOutsideClick
      dismissOnModal
      autoFocusOnKeyboard
      triggerClassName="query-status-segment bigquery-spend-chip"
      triggerTitle={title}
      triggerAriaLabel={`Today's BigQuery spend: ${label}`}
      triggerDataAttributes={{ 'data-bq-spend-day': spend.dayKey }}
      triggerOnPointerDown={keepFocus}
      triggerContent={
        <>
          <Icon name="graph" className="bigquery-spend-icon" />
          <span className="bigquery-spend-label">{label}</span>
        </>
      }
      popoverClassName="bigquery-spend-popover"
      popoverRole="dialog"
      popoverAriaLabel="Today's BigQuery Spend"
    >
      <div className="bigquery-spend-head">
        <div>
          <strong>Today&apos;s BigQuery Spend</strong>
          <div className="bigquery-spend-date">{spend.dayKey} · {spend.jobCount} {spend.jobCount === 1 ? 'job' : 'jobs'} · Since Varia started today (resets on reload)</div>
        </div>
        <div className="bigquery-spend-total">
          <strong>{formatBytes(spend.totalBytesBilled)}</strong>
          {prices && <span>{spend.totalBytesBilled > 0 ? formatDollars(spend.totalBytesBilled) : '$0.00'}</span>}
        </div>
      </div>

      <div className="bigquery-spend-note">
        <Icon name="info" />
        <span>On-demand estimate ($0 on slot reservations). Counts top-level queries, multi-server runs, remote grid sorts/filters/samples/reruns, and settled cancelled or detached jobs started by Varia since it started today (resets on reload). Excludes Job History re-attaches, Open Results, restored jobs, and background metadata or index queries.</span>
      </div>

      <div className="bigquery-spend-jobs">
        {spend.recentJobs.length === 0 ? (
          <div className="bigquery-spend-empty">No completed top-level BigQuery jobs counted since Varia started today.</div>
        ) : (
          spend.recentJobs.map(job => (
            <div key={job.key} className="bigquery-spend-job">
              <div className="bigquery-spend-job-main">
                <span className="bigquery-spend-job-stmt">{job.statementType ?? 'QUERY'}</span>
                <code className="bigquery-spend-job-id" title={`${job.project}:${job.location ? `${job.location}.` : ''}${job.jobId}`}>{job.jobId}</code>
                <span className="bigquery-spend-job-time">{formatTime(job.completedAt)}</span>
              </div>
              <div className="bigquery-spend-job-cost">
                {job.cacheHit ? (
                  <span className="bigquery-spend-cached">Cached (0 B)</span>
                ) : (
                  <>
                    <span>{formatBytes(job.bytesBilled)}</span>
                    {prices && <span className="bigquery-spend-dollars">{formatDollars(job.bytesBilled)}</span>}
                  </>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="bigquery-spend-foot">
        <button
          type="button"
          className="ui-button"
          disabled={spend.jobCount === 0}
          onClick={() => bigQuerySpend.resetToday()}
        >
          Reset Today
        </button>
        <button type="button" className="ui-button" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
    </StateChipPopover>
  )
}
