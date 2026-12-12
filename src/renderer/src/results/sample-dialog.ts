import { SnapshotStore } from '../core/store'
import type { EntryKey, ResultsService } from './ResultsService'
import { rowBytesOf } from './sample'

/** Load sample's dialog while it is open: the windowed result it samples, its rows (BigQuery's total), a row's projected size
 *  in memory and the result memory free when it opened. */
export interface SampleRequest {
  readonly tabId: string; readonly key: EntryKey; readonly name: string; readonly resultId: number; readonly generation: number
  readonly total: number; readonly rowBytes?: number; readonly freeBytes?: number
}

/** Load sample's dialog (docs/bigquery.md, Load a sample); App mounts it while a request is set. */
export class SampleDialogService extends SnapshotStore<{ readonly request?: SampleRequest }> {
  private readonly unsubscribe: () => void
  constructor(private readonly results: Pick<ResultsService, 'sampleSource' | 'subscribe'>) {
    super({})
    // A BigQuery re-run may replace the stored result without changing the entry key.
    this.unsubscribe = results.subscribe(() => {
      const request = this.getSnapshot().request
      if (request && !this.matches(request)) this.close()
    })
  }
  /** Opens the dialog for a windowed result that can be sampled now; false (nothing opens) otherwise. */
  open(tabId: string, key: EntryKey): boolean {
    const source = this.results.sampleSource(tabId, key)
    if (!source) return false
    const rowBytes = rowBytesOf(source.projectedBytes, source.total)
    this.publish({ request: { tabId, key, name: source.name, resultId: source.resultId, generation: source.generation, total: source.total, ...rowBytes ? { rowBytes } : {}, ...source.freeBytes === undefined ? {} : { freeBytes: source.freeBytes } } })
    return true
  }
  private matches(request: SampleRequest): boolean {
    const source = this.results.sampleSource(request.tabId, request.key)
    return source?.generation === request.generation && source.resultId === request.resultId
  }
  /** A late click must neither dismiss a newer dialog nor sample a replacement before its next publication. */
  accept(request: SampleRequest): boolean {
    if (this.getSnapshot().request !== request) return false
    this.close()
    return this.matches(request)
  }
  close(): void { if (this.getSnapshot().request) this.publish({}) }
  dispose(): void { this.unsubscribe(); this.publish({}); this.clearListeners() }
}
