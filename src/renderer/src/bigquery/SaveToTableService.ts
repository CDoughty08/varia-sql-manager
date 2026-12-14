// Coordinates opening the zero-requery "Save Results to BigQuery Table…" dialog from the Results toolbar or commands.
import { SnapshotStore } from '../core/store'

export interface SaveToTableRequest {
  readonly connectionId: string
  readonly defaultProject: string
  readonly defaultDataset?: string
  readonly sourceLabel: string
  readonly environment?: string
  readonly resultId?: number
  readonly generation?: number
  readonly jobId?: string
  readonly location?: string
}

export interface SaveToTableSnapshot {
  readonly request?: SaveToTableRequest
}

export class SaveToTableService extends SnapshotStore<SaveToTableSnapshot> {
  constructor() {
    super({})
  }

  open(request: SaveToTableRequest): void {
    this.publish({ request })
  }

  close(): void {
    if (!this.getSnapshot().request) return
    this.publish({})
  }
}
