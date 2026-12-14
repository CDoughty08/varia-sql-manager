// Custom document provider for standalone BigQuery Query Plan tabs opened from Job History (kind: 'bigQueryPlan').
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

export interface BigQueryPlanTabState {
  readonly id: string
  readonly connectionId: string
  readonly jobId: string
  readonly location?: string
  readonly allUsers?: boolean
}

export interface BigQueryPlanSnapshot {
  readonly tabs: Readonly<Record<string, BigQueryPlanTabState>>
}

export class BigQueryPlanService extends SnapshotStore<BigQueryPlanSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'bigQueryPlan' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly registration: Disposable

  private readonly focusTab?: (id: string) => void

  constructor(
    private readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'activate'>,
    options?: { readonly focus?: (id: string) => void }
  ) {
    super({ tabs: {} })
    this.focusTab = options?.focus
    this.registration = documents.registerProvider(this)
  }

  open(params: { readonly connectionId: string; readonly jobId: string; readonly location?: string; readonly allUsers?: boolean }): string {
    const existing = Object.values(this.getSnapshot().tabs).find(
      tab => tab.connectionId === params.connectionId && tab.jobId === params.jobId && tab.location === params.location
    )
    if (existing) {
      this.documents.activate(existing.id)
      return existing.id
    }
    const shortId = params.jobId.length > 24 ? `${params.jobId.slice(0, 21)}…` : params.jobId
    const doc = this.documents.openCustom('bigQueryPlan', `Query Plan - ${shortId}`, params.connectionId, '')
    const entry: BigQueryPlanTabState = {
      id: doc.id,
      connectionId: params.connectionId,
      jobId: params.jobId,
      ...params.location ? { location: params.location } : {},
      ...params.allUsers ? { allUsers: true } : {}
    }
    this.publish({ tabs: { ...this.getSnapshot().tabs, [doc.id]: entry } })
    return doc.id
  }

  get(id: string): BigQueryPlanTabState | undefined {
    return this.getSnapshot().tabs[id]
  }

  async save(): Promise<boolean> { return false }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.focusTab?.(id) }
  follows(): boolean { return false }

  closed(id: string): void {
    const current = this.getSnapshot().tabs
    if (!(id in current)) return
    const next = { ...current }
    delete next[id]
    this.publish({ tabs: next })
  }

  dispose(): void {
    this.registration.dispose()
  }
}
