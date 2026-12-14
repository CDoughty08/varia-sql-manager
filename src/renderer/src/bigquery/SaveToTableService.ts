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
}

export function formatCopySuccessMessage(saved: BigQueryCopyToTableResult): string {
  const destPath = `${saved.destination.project}.${saved.destination.dataset}.${saved.destination.table}`
  const detailParts: string[] = []
  if (saved.rowsCopied !== undefined) detailParts.push(`${saved.rowsCopied.toLocaleString('en-US')} rows`)
  if (saved.bytesCopied !== undefined) detailParts.push(formatBytes(saved.bytesCopied))
  const action = saved.writeDisposition === 'WRITE_TRUNCATE' ? 'Overwrote' : 'Saved results to'
  return `${action} BigQuery table ${destPath}${detailParts.length ? ` (${detailParts.join(', ')})` : ''} with a free copy job.`
}

export class SaveToTableService extends SnapshotStore<SaveToTableSnapshot> {
  constructor(private readonly deps: SaveToTableServiceDeps = {}) {
    super({})
  }

  open(request: SaveToTableRequest): void {
    this.publish({ request })
  }

  close(): void {
    if (!this.getSnapshot().request) return
    this.publish({})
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
    if (!api?.bigQueryCopyToTable) {
      const msg = 'BigQuery copy API is unavailable.'
      notifications?.notify({ severity: 'error', message: msg })
      return { ok: false, error: msg }
    }
    const stillOpen = () => overrides?.isDialogOpen ? overrides.isDialogOpen() : this.getSnapshot().request === request
    try {
      const res = await api.bigQueryCopyToTable({
        connectionId: request.connectionId,
        ...request.resultId !== undefined && request.generation !== undefined
          ? { resultId: request.resultId, generation: request.generation }
          : { jobId: request.jobId, ...request.location ? { location: request.location } : {} },
        destination,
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
    }
  }
}
