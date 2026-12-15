// Custom document provider for standalone BigQuery Query Plan tabs opened from Job History and query hints (kind: 'bigQueryPlan').
import type { VariaApi } from '../../../shared/contracts'
import type { BigQueryJobPlan, PlanStatement } from '../../../shared/bigquery/plan'
import type { QueryRunJob } from '../services/query-run-evidence'
import { bigQueryPlanCacheKey, clearBigQueryPlanCacheForConnection, readBigQueryPlanCache, writeBigQueryPlanCache } from './BigQueryPlanCache'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'

export interface BigQueryPlanTabState {
  readonly id: string
  readonly connectionId: string
  readonly jobId: string
  readonly location?: string
  readonly allUsers?: boolean
  /** Explicit statement clicks reset the viewer, including a previously selected script child. */
  readonly reveal?: { readonly key: string; readonly revision: number }
}

export interface BigQueryPlanSnapshot {
  readonly tabs: Readonly<Record<string, BigQueryPlanTabState>>
}

export class BigQueryPlanService extends SnapshotStore<BigQueryPlanSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'bigQueryPlan' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly registration: Disposable

  private navigation = 0
  private disposed = false
  // The existing LRU skips large plans. Hand one response straight to the next viewer, never keep a plan per tab.
  private pending?: { connectionId: string; revision: number; plan: BigQueryJobPlan }

  constructor(
    private readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'activate'>,
    private readonly options?: { readonly focus?: (id: string) => void; readonly api?: Pick<VariaApi, 'bigQueryJobPlan'> }
  ) {
    super({ tabs: {} })
    this.registration = documents.registerProvider(this)
  }

  open(params: { readonly connectionId: string; readonly jobId: string; readonly location?: string; readonly allUsers?: boolean }): string {
    ++this.navigation
    return this.show(params)
  }

  /** Only the run owner can supply permission to navigate. Verify it again after the provider replies. */
  async openOwnPlan(job: QueryRunJob, statement: PlanStatement, current: () => boolean): Promise<boolean> {
    if (!this.options?.api || this.disposed || !current()) return false
    const revision = ++this.navigation
    const { connectionId, project, jobId, location } = job
    const result = await this.options.api.bigQueryJobPlan({ connectionId, jobId, location, statement, allUsers: false })
    if (!result.ok || this.disposed || revision !== this.navigation || !current()) return false
    const plan = result.value
    if (plan.project !== project || plan.jobId !== jobId || plan.location !== location || plan.statementType !== statement
      || plan.state !== 'done' || plan.error || plan.cacheHit || plan.numChildJobs || plan.childJobs?.length
      || plan.childJobsTruncated || !plan.stages.length) return false

    // Only the strict route proves the raw reference. Never accept a normal history or output cache entry here.
    const key = 'statement|' + project + '|' + statement + '|' + bigQueryPlanCacheKey(connectionId, jobId, location, false)
    writeBigQueryPlanCache(key, connectionId, plan)
    this.pending = { connectionId, revision, plan }
    const id = this.show({ connectionId, jobId, location, reveal: { key, revision } })
    if (this.get(id)?.reveal?.revision !== revision) return false
    this.focus(id)
    return true
  }

  statementPlan(reveal: NonNullable<BigQueryPlanTabState['reveal']>) {
    return this.pending?.revision === reveal.revision ? this.pending.plan : readBigQueryPlanCache(reveal.key)
  }

  mounted(revision: number) {
    if (this.pending?.revision === revision) this.pending = undefined
  }

  disconnected(connectionId: string) {
    if (this.pending?.connectionId === connectionId) this.pending = undefined
    clearBigQueryPlanCacheForConnection(connectionId)
  }

  private show(params: Omit<BigQueryPlanTabState, 'id'>): string {
    const existing = Object.values(this.getSnapshot().tabs).find(
      tab => tab.connectionId === params.connectionId && tab.jobId === params.jobId && tab.location === params.location
        && !!tab.allUsers === !!params.allUsers
    )
    if (existing) {
      if (existing.reveal || params.reveal) {
        if (existing.reveal) this.mounted(existing.reveal.revision)
        this.publish({ tabs: { ...this.getSnapshot().tabs, [existing.id]: { ...params, id: existing.id } } })
      }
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
      ...params.allUsers ? { allUsers: true } : {},
      ...params.reveal ? { reveal: params.reveal } : {}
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
  focus(id: string): void { this.options?.focus?.(id) }
  follows(): boolean { return false }

  closed(id: string): void {
    const current = this.getSnapshot().tabs
    if (!(id in current)) return
    if (current[id].reveal) this.mounted(current[id].reveal.revision)
    const next = { ...current }
    delete next[id]
    this.publish({ tabs: next })
  }

  dispose(): void {
    this.disposed = true
    this.pending = undefined
    this.registration.dispose()
  }
}
