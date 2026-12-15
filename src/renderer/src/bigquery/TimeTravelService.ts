// Coordinates opening the BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`) helper dialog from Object Explorer.
import type { TimeTravelMode } from '../../../shared/bigquery/time-travel'
import { SnapshotStore } from '../core/store'

export interface TimeTravelRequest {
  readonly connectionId: string
  readonly project: string
  readonly dataset: string
  readonly table: string
  readonly initialMode: TimeTravelMode
  readonly maxTimeTravelHours?: number
}

export interface TimeTravelSnapshot {
  readonly request?: TimeTravelRequest
}

export class TimeTravelService extends SnapshotStore<TimeTravelSnapshot> {
  constructor() {
    super({})
  }

  open(request: TimeTravelRequest): void {
    this.publish({ request })
  }

  close(): void {
    if (!this.getSnapshot().request) return
    this.publish({})
  }
}
