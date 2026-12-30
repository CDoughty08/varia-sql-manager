// Coordinates opening and executing the zero-requery "Save Results to BigQuery Table…" dialog (docs/bigquery.md).
// Owns copy execution so closing the dialog mid-copy (Cancel or Escape) never hides a completed overwrite or error:
// NotificationService always receives the final outcome.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { formatBytes } from '../../../shared/bigquery/cost'
import type {
  BigQueryCopyDestination,
  BigQueryCopyToTableResult,
  BigQueryWriteDisposition
} from '../../../shared/bigquery/copy'
import type { ConnectionService } from '../services/connections'
import type { NotificationService } from '../core/notifications'
import { SnapshotStore } from '../core/store'

export interface SaveToTableRequest {
  readonly connectionId: string
  readonly defaultProject: string
  readonly defaultDataset?: string
  readonly sourceLabel: string
  /** Disclosed in the dialog when the grid only kept a subset of rows (MaxRows < TotalRows), noting the full destination table is copied. */
  readonly fullTableNote?: string
  readonly environment?: string
  readonly readOnly?: boolean
  readonly resultId?: number
  readonly generation?: number
  readonly jobId?: string
  readonly location?: string
}

export interface SaveToTableSnapshot {
  readonly request?: SaveToTableRequest
}

export interface SaveToTableServiceDeps {
  readonly api?: Partial<Pick<VariaApi, 'bigQueryCopyToTable'>>
  readonly notifications?: Pick<NotificationService, 'notify'>
  readonly connections?: Pick<ConnectionService, 'get' | 'subscribe'>
}

export function formatCopySuccessMessage(saved: BigQueryCopyToTableResult): string {
  const destPath = `${saved.destination.project}.${saved.destination.dataset}.${saved.destination.table}`
  const detailParts: string[] = []
  if (saved.rowsCopied !== undefined) detailParts.push(`${saved.rowsCopied.toLocaleString('en-US')} rows`)
  if (saved.bytesCopied !== undefined) detailParts.push(formatBytes(saved.bytesCopied))
  const action = saved.writeDisposition === 'WRITE_TRUNCATE' ? 'Overwrote' : 'Saved results to'
  return `${action} BigQuery table ${destPath}${detailParts.length ? ` (${detailParts.join(', ')})` : ''} with a free copy job.`
}

function copyFlightKey(request: SaveToTableRequest, destination: BigQueryCopyDestination): string {
  const source = request.resultId !== undefined && request.generation !== undefined
    ? `r:${request.generation}:${request.resultId}`
    : `j:${request.jobId ?? ''}:${request.location ?? ''}`
  const dest = `${destination.project.trim().toLowerCase()}.${destination.dataset.trim()}.${destination.table.trim()}`
  return `${request.connectionId}|${source}|${dest}`
}

export class SaveToTableService extends SnapshotStore<SaveToTableSnapshot> {
  private readonly inFlight = new Set<string>()
  private readonly stopConnections?: () => void

  constructor(private readonly deps: SaveToTableServiceDeps = {}) {
    super({})
    if (deps.connections?.subscribe) {
      this.stopConnections = deps.connections.subscribe(() => this.syncConnection())
    }
  }

  private isConnectionLive(connectionId: string): boolean {
    if (!this.deps.connections) return true
    const conn = this.deps.connections.get(connectionId)
    return !!conn && !conn.lost && (!conn.lifecycle || conn.lifecycle.state === 'connected')
  }

  private syncConnection(): void {
    const req = this.getSnapshot().request
    if (req && !this.isConnectionLive(req.connectionId)) {
      this.close()
    }
  }

  open(request: SaveToTableRequest): void {
    if (!this.isConnectionLive(request.connectionId)) return
    this.publish({ request })
  }

  close(): void {
    if (!this.getSnapshot().request) return
    this.publish({})
  }

  dispose(): void {
    this.stopConnections?.()
    this.close()
  }

  /**
   * Executes the BigQuery copy job independent of dialog mount state so Cancel / Escape mid-copy never suppresses
   * the final toast (especially after a confirmed WRITE_TRUNCATE overwrite).
   */
  async executeCopy(
    request: SaveToTableRequest,
    destination: BigQueryCopyDestination,
    writeDisposition: BigQueryWriteDisposition,
    overrides?: {
      readonly api?: Partial<Pick<VariaApi, 'bigQueryCopyToTable'>>
      readonly notifications?: Pick<NotificationService, 'notify'>
      readonly isDialogOpen?: () => boolean
    }
  ): Promise<ApiResult<BigQueryCopyToTableResult>> {
    const api = overrides?.api ?? this.deps.api ?? (typeof window !== 'undefined' ? window.varia : undefined)
    const notifications = overrides?.notifications ?? this.deps.notifications
    if (!this.isConnectionLive(request.connectionId)) {
      const msg = 'The BigQuery connection is no longer connected.'
      if (this.getSnapshot().request === request) this.close()
      notifications?.notify({ severity: 'error', message: `Save to BigQuery table failed: ${msg}` })
      return { ok: false, error: msg }
    }
    if (!api?.bigQueryCopyToTable) {
      const msg = 'BigQuery copy API is unavailable.'
      notifications?.notify({ severity: 'error', message: msg })
      return { ok: false, error: msg }
    }
    const normalizedDest: BigQueryCopyDestination = {
      project: destination.project.trim(),
      dataset: destination.dataset.trim(),
      table: destination.table.trim()
    }
    const destPath = `${normalizedDest.project}.${normalizedDest.dataset}.${normalizedDest.table}`
    const flightKey = copyFlightKey(request, normalizedDest)
    if (this.inFlight.has(flightKey)) {
      return {
        ok: false,
        error: `A copy to ${destPath} is still running; its outcome will appear in notifications.`
      }
    }
    const stillOpen = () => overrides?.isDialogOpen ? overrides.isDialogOpen() : this.getSnapshot().request === request
    this.inFlight.add(flightKey)
    try {
      const res = await api.bigQueryCopyToTable({
        connectionId: request.connectionId,
        ...request.resultId !== undefined && request.generation !== undefined
          ? { resultId: request.resultId, generation: request.generation }
          : { jobId: request.jobId, ...request.location ? { location: request.location } : {} },
        destination: normalizedDest,
        writeDisposition,
        ...request.readOnly !== undefined ? { readOnly: request.readOnly } : {}
      })
      if (!res.ok) {
        if (!stillOpen()) {
          notifications?.notify({ severity: 'error', message: `Save to BigQuery table failed: ${res.error}` })
        }
        return res
      }
      notifications?.notify({ severity: 'info', message: formatCopySuccessMessage(res.value) })
      if (this.getSnapshot().request === request) this.close()
      return res
    } catch (err) {
      const message = err instanceof Error ? err.message : 'BigQuery copy job failed.'
      if (!stillOpen()) {
        notifications?.notify({ severity: 'error', message: `Save to BigQuery table failed: ${message}` })
      }
      return { ok: false, error: message }
    } finally {
      this.inFlight.delete(flightKey)
    }
  }
}
