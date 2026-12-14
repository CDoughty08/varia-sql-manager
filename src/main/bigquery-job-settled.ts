import type { BigQueryJobSummary } from '../shared/contracts'
import { bigQueryJobSettledEventSchema } from '../shared/ipc/port-messages'

export interface BigQueryJobSettledTarget {
  isDestroyed(): boolean
  send(channel: 'varia:bigquery-job-settled', job: BigQueryJobSummary): void
}

/**
 * Main's branch of `onGlobalEvent` for `bigquery.jobSettled`: validates the event strictly and forwards the
 * settled job summary to the main window when live. Returns whether the event was a `bigquery.jobSettled`
 * (sent or dropped), so the caller stops checking other global event schemas.
 */
export function forwardBigQueryJobSettled(event: unknown, target: BigQueryJobSettledTarget | null | undefined): boolean {
  if (typeof event !== 'object' || event === null || (event as { type?: unknown }).type !== 'bigquery.jobSettled') return false
  const settled = bigQueryJobSettledEventSchema.safeParse(event)
  if (!settled.success) return true
  if (target && !target.isDestroyed()) {
    target.send('varia:bigquery-job-settled', settled.data.job)
  }
  return true
}
