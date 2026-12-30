// Custom document provider for standalone BigQuery Query Plan tabs opened from Job History and query hints (kind: 'bigQueryPlan').
import type { VariaApi } from '../../../shared/contracts'
import type { BigQueryJobPlan, PlanStatement } from '../../../shared/bigquery/plan'
import type { QueryRunJob } from '../services/query-run-evidence'
import { bigQueryPlanCacheKey, clearBigQueryPlanCacheForConnection, readBigQueryPlanCache, writeBigQueryPlanCache } from './BigQueryPlanCache'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { CustomDocumentTargets, type FollowingDocumentTargetOptions } from '../services/custom-document-targets'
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

const maxRetainedStatementPlans = 24

export class BigQueryPlanService extends SnapshotStore<BigQueryPlanSnapshot> implements Disposable, CustomDocumentProvider {
  readonly kind = 'bigQueryPlan' as const
  readonly saves = false
  readonly inSaveAll = false
  private readonly registration: Disposable

  private navigation = 0
  private reading?: { job: QueryRunJob; statement: PlanStatement; response: ReturnType<VariaApi['bigQueryJobPlan']> }
  private readonly stop: () => void
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false
  // The existing LRU skips large plans or can evict while other plans open; retain active open tab plans until closed/disconnected.
  private pending?: { connectionId: string; revision: number; plan: BigQueryJobPlan }
  private readonly retainedPlans = new Map<string, { readonly connectionId: string; readonly revision: number; readonly plan: BigQueryJobPlan }>()

  constructor(
    private readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'activate' | 'subscribe'> & Partial<Pick<DocumentService, 'get'>> & { getSnapshot(): { activeId: string } },
    private readonly options: FollowingDocumentTargetOptions & {
      readonly revealDocument?: (id: string) => void
      readonly focus?: (id: string, current: () => boolean) => void
      readonly api?: Pick<VariaApi, 'bigQueryJobPlan'>
      readonly unavailable?: () => void
    }
  ) {
    super({ tabs: {} })
    this.targetBindings = new CustomDocumentTargets(options)
    this.registration = documents.registerProvider(this)
    // A round trip to another tab must also dismiss an outstanding reveal or deferred focus.
    let active = documents.getSnapshot().activeId
    this.stop = documents.subscribe(() => {
      const next = documents.getSnapshot().activeId
      if (next !== active) {
        active = next
        this.retire()
      }
      this.followTabs()
    })
  }

  /** A reconnect moved a tab to a new connection of its project: its plan is read, and reloaded, through that one. */
  private followTabs() {
    const { tabs } = this.getSnapshot()
    const moved = Object.values(tabs).flatMap(tab => {
      const connectionId = this.documents.get?.(tab.id)?.connectionId
      return connectionId && connectionId !== tab.connectionId && this.targetBindings.matchesConnection(tab.id, connectionId) ? [[tab.id, { ...tab, connectionId }] as const] : []
    })
    if (moved.length) this.publish({ tabs: { ...tabs, ...Object.fromEntries(moved) } })
  }

  private retire() {
    this.reading = undefined
    ++this.navigation
  }

  open(params: { readonly connectionId: string; readonly jobId: string; readonly location?: string; readonly allUsers?: boolean }): string {
    this.retire()
    return this.show(params)
  }

  /** Only the run owner can supply permission to navigate. Verify it again after the provider replies. */
  async openOwnPlan(job: QueryRunJob, statement: PlanStatement, current: () => boolean): Promise<boolean> {
    if (!this.options.api || this.disposed || !current()) return false
    const revision = ++this.navigation
    const { connectionId, project, jobId, location } = job
    // A second click can share the pending read only for this exact run receipt. The newest
    // activation still owns navigation, and a later click after settlement always reads again.
    let result: Awaited<ReturnType<VariaApi['bigQueryJobPlan']>> | undefined
    try {
      if (this.reading?.job !== job || this.reading.statement !== statement) {
        const response = this.options.api.bigQueryJobPlan({ connectionId, jobId, location, statement, allUsers: false })
        this.reading = { job, statement, response }
      }
      result = await this.reading.response
    } catch {
      // An active request gets the same generic notice for provider and transport failures.
    } finally {
      if (revision === this.navigation) this.reading = undefined
    }
    // The source editor can remain visible after closing a plan in a split. Only this service
    // knows whether the user dismissed the request while it was pending.
    if (this.disposed || revision !== this.navigation || !current()) return false
    const plan = result?.ok ? result.value : undefined
    if (!plan || plan.project !== project || plan.jobId !== jobId || plan.location !== location || plan.statementType !== statement
      || plan.state !== 'done' || plan.error || plan.cacheHit || plan.numChildJobs || plan.childJobs?.length
      || plan.childJobsTruncated || !plan.stages.length) {
      this.options.unavailable?.()
      return false
    }

    // Only the strict route proves the raw reference. Never accept a normal history or output cache entry here.
    const key = 'statement|' + project + '|' + statement + '|' + bigQueryPlanCacheKey(connectionId, jobId, location, false)
    writeBigQueryPlanCache(key, connectionId, plan)
    this.pending = { connectionId, revision, plan }
    const id = this.show({ connectionId, jobId, location, reveal: { key, revision } })
    if (this.get(id)?.reveal?.revision !== revision || this.documents.getSnapshot().activeId !== id) {
      if (this.pending?.revision === revision) this.pending = undefined
      return false
    }
    this.retainOpenPlan(id, { connectionId, revision, plan })
    // Activation alone leaves a reused tab behind a popout or another maximized group.
    this.options.revealDocument?.(id)
    this.focus(id)
    return true
  }

  private retainOpenPlan(id: string, entry: { readonly connectionId: string; readonly revision: number; readonly plan: BigQueryJobPlan }): void {
    this.retainedPlans.delete(id)
    this.retainedPlans.set(id, entry)
    while (this.retainedPlans.size > maxRetainedStatementPlans) {
      const oldest = this.retainedPlans.keys().next().value as string | undefined
      if (!oldest) break
      this.retainedPlans.delete(oldest)
    }
  }

  statementPlan(reveal: NonNullable<BigQueryPlanTabState['reveal']>, documentId?: string) {
    if (this.pending?.revision === reveal.revision) return this.pending.plan
    if (documentId) {
      const retained = this.retainedPlans.get(documentId)
      if (retained?.revision === reveal.revision) {
        this.retainedPlans.delete(documentId)
        this.retainedPlans.set(documentId, retained)
        return retained.plan
      }
    }
    for (const [id, retained] of this.retainedPlans.entries()) {
      if (retained.revision === reveal.revision) {
        this.retainedPlans.delete(id)
        this.retainedPlans.set(id, retained)
        return retained.plan
      }
    }
    return readBigQueryPlanCache(reveal.key)
  }

  mounted(revision: number) {
    if (this.pending?.revision === revision) this.pending = undefined
  }

  disconnected(connectionId: string) {
    if (this.reading?.job.connectionId === connectionId || this.get(this.documents.getSnapshot().activeId)?.connectionId === connectionId)
      this.retire()
    if (this.pending?.connectionId === connectionId) this.pending = undefined
    for (const [id, entry] of [...this.retainedPlans.entries()]) {
      if (entry.connectionId === connectionId) this.retainedPlans.delete(id)
    }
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
        this.retainedPlans.delete(existing.id)
        this.publish({ tabs: { ...this.getSnapshot().tabs, [existing.id]: { ...params, id: existing.id } } })
      }
      this.documents.activate(existing.id)
      return existing.id
    }
    const shortId = params.jobId.length > 24 ? `${params.jobId.slice(0, 21)}…` : params.jobId
    const doc = this.documents.openCustom('bigQueryPlan', `Query Plan - ${shortId}`, params.connectionId, '')
    this.targetBindings.bind(doc.id, params.connectionId)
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
  focus(id: string): void {
    const revision = this.navigation
    this.options.focus?.(id, () => !this.disposed && revision === this.navigation &&
      this.documents.getSnapshot().activeId === id && !!this.get(id))
  }
  follows(): boolean { return false }
  canFollowTarget(id: string, targetId: string): boolean { return this.targetBindings.canFollowTarget(id, targetId) }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.targetBindings.coalesceTarget(id, fromTargetId, toTargetId) }

  closed(id: string): void {
    this.targetBindings.forget(id)
    this.retainedPlans.delete(id)
    const current = this.getSnapshot().tabs
    if (!(id in current)) return
    const tab = current[id], job = this.reading?.job
    if (job && !tab.allUsers && tab.connectionId === job.connectionId && tab.jobId === job.jobId && tab.location === job.location)
      this.retire()
    if (tab.reveal) this.mounted(tab.reveal.revision)
    const next = { ...current }
    delete next[id]
    this.publish({ tabs: next })
  }

  dispose(): void {
    this.disposed = true
    this.stop()
    this.retire()
    this.pending = undefined
    this.retainedPlans.clear()
    this.registration.dispose()
  }
}
