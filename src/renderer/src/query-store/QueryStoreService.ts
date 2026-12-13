import type { ApiResult } from '../../../shared/contracts'
import type { ActionExecuteRequest, ActionExecuteResult, ActionScriptRequest, ActionScriptResult } from '../../../shared/actions/schema'
import { environmentPreset } from '../../../shared/environments'
import {
  availableQueryStoreMetrics,
  queryStoreMetricSpecs,
  type QueryStoreAction,
  type QueryStoreMetric,
  type QueryStoreStatistic,
  type QueryStoreView,
  type QueryStoreWindow
} from '../../../shared/query-store/catalog'
import type {
  QueryStoreCapabilitiesDto,
  QueryStoreDetailDto,
  QueryStoreError,
  QueryStoreOptionsDto,
  QueryStorePlanActionRequest,
  QueryStorePlanDto,
  QueryStoreQueryRequest,
  QueryStoreQueryResult,
  QueryStoreRankedRowDto,
  QueryStoreSummaryDto
} from '../../../shared/query-store/schema'
import type { ScriptDestination } from '../../../shared/scripting/catalog'
import type { ComparisonInput } from '../plans/comparison-inputs'
import type { ScriptContent } from '../kit/ScriptDrawer'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { NotificationService } from '../core/notifications'
import type { DocumentService } from '../services/documents'
import type { ConnectionService } from '../services/connections'
import type { FileService } from '../services/files'

export interface QueryStoreScriptState {
  readonly open: boolean
  readonly size: number
  readonly action?: QueryStoreAction
  readonly queryId?: number
  readonly planId?: number
  readonly content: ScriptContent
  readonly notice?: string
}

export interface QueryStoreDocumentState {
  readonly documentId: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly database: string
  readonly environment?: string
  readonly serverMajor?: number
  readonly engineEdition?: number
  readonly view: QueryStoreView
  readonly window: QueryStoreWindow
  readonly metric: QueryStoreMetric
  readonly statistic: QueryStoreStatistic
  readonly searchText: string
  readonly loadingOverview: boolean
  readonly loadingRanked: boolean
  readonly loadingDetail: boolean
  readonly loadingPlanXml: boolean
  readonly executingAction: boolean
  readonly overviewError?: QueryStoreError
  readonly rankedError?: QueryStoreError
  readonly detailError?: QueryStoreError
  readonly planXmlError?: QueryStoreError
  readonly options?: QueryStoreOptionsDto
  readonly capabilities?: QueryStoreCapabilitiesDto
  readonly summary?: QueryStoreSummaryDto
  readonly rows: readonly QueryStoreRankedRowDto[]
  readonly rowsTruncated: boolean
  readonly selectedQueryId?: number
  readonly detail?: QueryStoreDetailDto
  readonly selectedPlanId?: number
  readonly comparePlanId?: number
  readonly planXml?: string
  readonly planXmlBytes?: number
  readonly script: QueryStoreScriptState
  readonly lastRefreshedAt?: number
}

export interface PlanComparisonTabState {
  readonly documentId: string
  readonly title: string
  readonly inputs: readonly [ComparisonInput, ComparisonInput]
}

export interface QueryStoreSnapshot {
  readonly documents: Readonly<Record<string, QueryStoreDocumentState>>
  readonly comparisons: Readonly<Record<string, PlanComparisonTabState>>
}

export interface QueryStoreBackendApi {
  queryStoreQuery(params: QueryStoreQueryRequest): Promise<ApiResult<QueryStoreQueryResult>>
  cancelQueryStore?(requestIds: readonly string[]): Promise<ApiResult<{ cancelled: number }>>
  scriptObjectAction(params: ActionScriptRequest): Promise<ApiResult<ActionScriptResult>>
  executeObjectAction(params: ActionExecuteRequest): Promise<ApiResult<ActionExecuteResult>>
  writeClipboardText?(text: string): Promise<ApiResult<unknown>>
}

export interface QueryStoreServiceDeps {
  readonly documents: Pick<DocumentService, 'openCustom' | 'activate' | 'close' | 'newQuery' | 'focusActive' | 'registerProvider'>
  readonly connections: Pick<ConnectionService, 'getSnapshot'>
  readonly notifications?: Pick<NotificationService, 'notify'>
  readonly files?: Pick<FileService, 'saveCopy'>
  readonly api?: QueryStoreBackendApi
}

const maxCachedPlansPerDoc = 24

function defaultApi(): QueryStoreBackendApi {
  return {
    queryStoreQuery: params => window.varia.queryStoreQuery(params),
    cancelQueryStore: ids => window.varia.cancelQueryStore(ids),
    scriptObjectAction: params => window.varia.scriptObjectAction(params),
    executeObjectAction: params => window.varia.executeObjectAction(params),
    writeClipboardText: text => window.varia.writeClipboardText(text)
  }
}

function defaultScriptState(): QueryStoreScriptState {
  return { open: false, size: 0.28, content: { state: 'idle', message: 'Select Force Plan, Unforce Plan, or Remove Plan to preview its T-SQL.' } }
}

/** Builds a QueryStorePlanActionRequest routed strictly through ActionService (actions.script / actions.execute). */
export function buildQueryStorePlanAction(
  action: QueryStoreAction,
  connectionId: string,
  database: string,
  queryId: number,
  planId: number
): QueryStorePlanActionRequest {
  return {
    action,
    connectionId,
    requestId: crypto.randomUUID(),
    target: { kind: 'database', name: database },
    queryId,
    planId
  }
}

export function isProductionTarget(environment?: string): boolean {
  return environmentPreset(environment) === 'Production'
}

export function formatQueryStoreMetricValue(metric: QueryStoreMetric, value: number): string {
  if (!Number.isFinite(value)) return '0'
  const spec = queryStoreMetricSpecs[metric]
  if (spec.unit === 'ms') {
    if (value >= 1000) return `${(value / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 })} s`
    return `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms`
  }
  if (spec.unit === 'kb') {
    if (value >= 1024) return `${(value / 1024).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB`
    return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`
  }
  if (spec.unit === 'dop') return value.toLocaleString(undefined, { maximumFractionDigits: 1 })
  return Math.round(value).toLocaleString()
}

export function buildComparisonInput(
  database: string,
  serverLabel: string,
  queryId: number,
  plan: QueryStorePlanDto,
  xml: string
): ComparisonInput {
  const forced = plan.isForcedPlan ? ' (Forced)' : ''
  const label = `Query #${queryId} · Plan #${plan.planId}${forced}`
  const provenance = [
    `Query Store · ${serverLabel} / ${database}`,
    `Query #${queryId}`,
    `Plan #${plan.planId}${forced}`,
    `${plan.executions.toLocaleString()} executions`,
    `Avg duration ${formatQueryStoreMetricValue('duration', plan.avgDurationMs)}`
  ].join(' · ')
  return Object.freeze({
    label,
    xml,
    provenance,
    source: Object.freeze({
      key: `queryStore:${database}:${queryId}:${plan.planId}`,
      label,
      read: async () => xml
    })
  })
}

export class QueryStoreService extends SnapshotStore<QueryStoreSnapshot> implements Disposable {
  private readonly docs = new Map<string, QueryStoreDocumentState>()
  private readonly comparisons = new Map<string, PlanComparisonTabState>()
  private readonly planXmlCache = new Map<string, Map<string, { xml: string; bytes: number }>>()
  private readonly inFlight = new Map<string, Set<string>>()
  private readonly generations = new Map<string, number>()
  private readonly api: QueryStoreBackendApi
  private readonly disposables: Disposable[] = []
  private disposed = false

  constructor(private readonly deps: QueryStoreServiceDeps) {
    super({ documents: {}, comparisons: {} })
    this.api = deps.api ?? defaultApi()
    this.disposables.push(
      deps.documents.registerProvider({
        kind: 'queryStore',
        inSaveAll: false,
        saves: false,
        save: async () => true,
        canClose: () => undefined,
        revision: () => 0,
        focus: () => {},
        closed: id => this.removeDocument(id),
        follows: () => false
      }),
      deps.documents.registerProvider({
        kind: 'planComparison',
        inSaveAll: false,
        saves: false,
        save: async () => true,
        canClose: () => undefined,
        revision: () => 0,
        focus: () => {},
        closed: id => this.removeComparison(id),
        follows: () => false
      })
    )
  }

  private emit(): void {
    if (this.disposed) return
    this.publish({
      documents: Object.fromEntries(this.docs),
      comparisons: Object.fromEntries(this.comparisons)
    })
  }

  private updateDoc(documentId: string, patch: Partial<QueryStoreDocumentState>): QueryStoreDocumentState | undefined {
    const current = this.docs.get(documentId)
    if (!current) return undefined
    const next: QueryStoreDocumentState = { ...current, ...patch }
    this.docs.set(documentId, next)
    this.emit()
    return next
  }

  private nextGen(key: string): number {
    const g = (this.generations.get(key) ?? 0) + 1
    this.generations.set(key, g)
    return g
  }

  private isCurrentGen(key: string, gen: number): boolean {
    return !this.disposed && this.generations.get(key) === gen
  }

  private trackRequest(documentId: string, requestId: string): () => void {
    let set = this.inFlight.get(documentId)
    if (!set) { set = new Set(); this.inFlight.set(documentId, set) }
    set.add(requestId)
    return () => { this.inFlight.get(documentId)?.delete(requestId) }
  }

  private cancelDocumentRequests(documentId: string): void {
    const ids = [...(this.inFlight.get(documentId) ?? [])]
    if (ids.length > 0) {
      this.inFlight.get(documentId)?.clear()
      void this.api.cancelQueryStore?.(ids)
    }
  }

  private removeDocument(documentId: string): void {
    this.cancelDocumentRequests(documentId)
    this.docs.delete(documentId)
    this.planXmlCache.delete(documentId)
    this.inFlight.delete(documentId)
    this.emit()
  }

  private removeComparison(documentId: string): void {
    this.comparisons.delete(documentId)
    this.emit()
  }

  /** Opens or focuses the Query Store Dashboard for `(connectionId, database)` on the chosen view. */
  open(connectionId: string, database: string, view: QueryStoreView = 'regressed'): string {
    for (const existing of this.docs.values()) {
      if (existing.connectionId === connectionId && existing.database.toLowerCase() === database.toLowerCase()) {
        this.deps.documents.activate(existing.documentId)
        if (existing.view !== view) this.setView(existing.documentId, view)
        return existing.documentId
      }
    }
    const conn = this.deps.connections.getSnapshot().find(c => c.id === connectionId)
    const serverLabel = conn?.server || 'SQL Server'
    const doc = this.deps.documents.openCustom('queryStore', `Query Store · ${database}`, connectionId, database)
    const state: QueryStoreDocumentState = {
      documentId: doc.id,
      connectionId,
      serverLabel,
      database,
      environment: conn?.environment,
      view,
      window: '1h',
      metric: 'duration',
      statistic: 'avg',
      searchText: '',
      loadingOverview: false,
      loadingRanked: false,
      loadingDetail: false,
      loadingPlanXml: false,
      executingAction: false,
      rows: [],
      rowsTruncated: false,
      script: defaultScriptState()
    }
    this.docs.set(doc.id, state)
    this.emit()
    void this.refresh(doc.id)
    return doc.id
  }

  /** Seeds a dashboard state directly (used by unit tests and visual verification). */
  seedDocument(state: QueryStoreDocumentState): void {
    this.docs.set(state.documentId, state)
    this.emit()
  }

  setView(documentId: string, view: QueryStoreView): void {
    const doc = this.updateDoc(documentId, { view })
    if (!doc) return
    if (view === 'overview') void this.loadOverview(documentId)
    else void this.loadRanked(documentId)
  }

  setWindow(documentId: string, window: QueryStoreWindow): void {
    const doc = this.updateDoc(documentId, { window })
    if (!doc) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setMetric(documentId: string, metric: QueryStoreMetric): void {
    const current = this.docs.get(documentId)
    if (!current) return
    if (metric === 'waitTime' && current.capabilities && !current.capabilities.supportsWaitStats) return
    const doc = this.updateDoc(documentId, { metric })
    if (!doc) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setStatistic(documentId: string, statistic: QueryStoreStatistic): void {
    const doc = this.updateDoc(documentId, { statistic })
    if (!doc) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setSearchText(documentId: string, searchText: string): void {
    this.updateDoc(documentId, { searchText })
  }

  submitTrackedSearch(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    if (doc.view !== 'tracked') this.updateDoc(documentId, { view: 'tracked' })
    void this.loadRanked(documentId)
  }

  async refresh(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc) return
    await this.loadOverview(documentId)
    const latest = this.docs.get(documentId)
    if (!latest) return
    if (latest.view !== 'overview') await this.loadRanked(documentId)
    else if (latest.selectedQueryId !== undefined) await this.loadDetail(documentId, latest.selectedQueryId)
  }

  async loadOverview(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const gen = this.nextGen(documentId + ':overview')
    const requestId = crypto.randomUUID()
    const untrack = this.trackRequest(documentId, requestId)
    this.updateDoc(documentId, { loadingOverview: true, overviewError: undefined })
    try {
      const response = await this.api.queryStoreQuery({
        connectionId: doc.connectionId,
        requestId,
        database: doc.database,
        operation: 'overview'
      })
      if (!this.isCurrentGen(documentId + ':overview', gen)) return
      if (!response.ok) {
        this.updateDoc(documentId, {
          loadingOverview: false,
          overviewError: { code: 'SQL_ERROR', message: response.error, retryable: true }
        })
        return
      }
      const data = response.value
      if (data.error) {
        this.updateDoc(documentId, { loadingOverview: false, overviewError: data.error })
        return
      }
      const current = this.docs.get(documentId)
      const supportsWaits = data.capabilities?.supportsWaitStats ?? true
      const nextMetric = !supportsWaits && current?.metric === 'waitTime' ? 'duration' : current?.metric ?? 'duration'
      this.updateDoc(documentId, {
        loadingOverview: false,
        overviewError: undefined,
        options: data.options,
        capabilities: data.capabilities,
        summary: data.summary,
        metric: nextMetric,
        lastRefreshedAt: Date.now()
      })
    } finally {
      untrack()
    }
  }

  async loadRanked(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const gen = this.nextGen(documentId + ':ranked')
    const requestId = crypto.randomUUID()
    const untrack = this.trackRequest(documentId, requestId)
    this.updateDoc(documentId, { loadingRanked: true, rankedError: undefined })
    try {
      const trimmed = doc.searchText.trim()
      const parsedId = doc.view === 'tracked' && /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : undefined
      const queryId = parsedId !== undefined && Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : undefined
      const searchText = doc.view === 'tracked' && queryId === undefined && trimmed.length > 0 ? trimmed : undefined
      const response = await this.api.queryStoreQuery({
        connectionId: doc.connectionId,
        requestId,
        database: doc.database,
        operation: 'ranked',
        view: doc.view === 'overview' ? 'regressed' : doc.view,
        window: doc.window,
        metric: doc.metric,
        statistic: doc.statistic,
        top: 200,
        ...queryId !== undefined ? { queryId } : {},
        ...searchText !== undefined ? { searchText } : {}
      })
      if (!this.isCurrentGen(documentId + ':ranked', gen)) return
      if (!response.ok) {
        this.updateDoc(documentId, {
          loadingRanked: false,
          rankedError: { code: 'SQL_ERROR', message: response.error, retryable: true }
        })
        return
      }
      const data = response.value
      if (data.error) {
        this.updateDoc(documentId, { loadingRanked: false, rankedError: data.error, rows: [], rowsTruncated: false })
        return
      }
      const rows = data.rows ?? []
      const current = this.docs.get(documentId)
      const stillSelected = current?.selectedQueryId !== undefined && rows.some(r => r.queryId === current.selectedQueryId)
      const nextSelected = stillSelected ? current!.selectedQueryId : rows[0]?.queryId
      this.updateDoc(documentId, {
        loadingRanked: false,
        rankedError: undefined,
        rows,
        rowsTruncated: !!data.truncated,
        selectedQueryId: nextSelected,
        lastRefreshedAt: Date.now()
      })
      if (nextSelected !== undefined) void this.loadDetail(documentId, nextSelected)
      else this.updateDoc(documentId, { detail: undefined, selectedPlanId: undefined, comparePlanId: undefined, planXml: undefined, planXmlBytes: undefined })
    } finally {
      untrack()
    }
  }

  selectQuery(documentId: string, queryId: number): void {
    const doc = this.docs.get(documentId)
    if (!doc || doc.selectedQueryId === queryId) return
    this.updateDoc(documentId, { selectedQueryId: queryId, selectedPlanId: undefined, comparePlanId: undefined, planXml: undefined, planXmlBytes: undefined, planXmlError: undefined })
    void this.loadDetail(documentId, queryId)
  }

  async loadDetail(documentId: string, queryId: number): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const gen = this.nextGen(documentId + ':detail')
    const requestId = crypto.randomUUID()
    const untrack = this.trackRequest(documentId, requestId)
    this.updateDoc(documentId, { loadingDetail: true, detailError: undefined })
    try {
      const response = await this.api.queryStoreQuery({
        connectionId: doc.connectionId,
        requestId,
        database: doc.database,
        operation: 'detail',
        window: doc.window,
        metric: doc.metric,
        statistic: doc.statistic,
        queryId
      })
      if (!this.isCurrentGen(documentId + ':detail', gen)) return
      if (!response.ok) {
        this.updateDoc(documentId, {
          loadingDetail: false,
          detailError: { code: 'SQL_ERROR', message: response.error, retryable: true }
        })
        return
      }
      const data = response.value
      if (data.error || !data.detail) {
        this.updateDoc(documentId, {
          loadingDetail: false,
          detailError: data.error ?? { code: 'NOT_FOUND', message: 'Query detail unavailable.', retryable: false },
          detail: undefined
        })
        return
      }
      const plans = data.detail.plans
      const current = this.docs.get(documentId)
      const keepSelected = current?.selectedPlanId !== undefined && plans.some(p => p.planId === current.selectedPlanId)
      const selectedPlanId = keepSelected ? current!.selectedPlanId : plans[0]?.planId
      const comparePlanId = plans.find(p => p.planId !== selectedPlanId)?.planId
      this.updateDoc(documentId, {
        loadingDetail: false,
        detailError: undefined,
        detail: data.detail,
        selectedPlanId,
        comparePlanId
      })
      if (selectedPlanId !== undefined) void this.loadPlanXml(documentId, queryId, selectedPlanId)
    } finally {
      untrack()
    }
  }

  selectPlan(documentId: string, planId: number): void {
    const doc = this.docs.get(documentId)
    if (!doc || doc.selectedQueryId === undefined) return
    const plans = doc.detail?.plans ?? []
    const comparePlanId = doc.comparePlanId === planId ? plans.find(p => p.planId !== planId)?.planId : doc.comparePlanId
    this.updateDoc(documentId, { selectedPlanId: planId, comparePlanId })
    void this.loadPlanXml(documentId, doc.selectedQueryId, planId)
  }

  setComparePlan(documentId: string, planId: number | undefined): void {
    this.updateDoc(documentId, { comparePlanId: planId })
  }

  private async fetchPlanXml(documentId: string, queryId: number, planId: number): Promise<{ xml: string; bytes: number } | { error: QueryStoreError }> {
    const doc = this.docs.get(documentId)
    if (!doc) return { error: { code: 'NOT_FOUND', message: 'Document closed.', retryable: false } }
    let cache = this.planXmlCache.get(documentId)
    if (!cache) { cache = new Map(); this.planXmlCache.set(documentId, cache) }
    const key = `${queryId}:${planId}`
    const hit = cache.get(key)
    if (hit) return hit

    const requestId = crypto.randomUUID()
    const untrack = this.trackRequest(documentId, requestId)
    try {
      const response = await this.api.queryStoreQuery({
        connectionId: doc.connectionId,
        requestId,
        database: doc.database,
        operation: 'planXml',
        queryId,
        planId
      })
      if (!response.ok) return { error: { code: 'SQL_ERROR', message: response.error, retryable: true } }
      if (response.value.error || !response.value.plan) {
        return { error: response.value.error ?? { code: 'NOT_FOUND', message: 'Plan XML was not found.', retryable: false } }
      }
      const value = { xml: response.value.plan.planXml, bytes: response.value.plan.xmlBytes }
      if (cache.size >= maxCachedPlansPerDoc) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(key, value)
      return value
    } finally {
      untrack()
    }
  }

  async loadPlanXml(documentId: string, queryId: number, planId: number): Promise<void> {
    const gen = this.nextGen(documentId + ':planXml')
    this.updateDoc(documentId, { loadingPlanXml: true, planXmlError: undefined })
    const result = await this.fetchPlanXml(documentId, queryId, planId)
    if (!this.isCurrentGen(documentId + ':planXml', gen)) return
    if ('error' in result) {
      this.updateDoc(documentId, { loadingPlanXml: false, planXmlError: result.error, planXml: undefined, planXmlBytes: undefined })
      return
    }
    this.updateDoc(documentId, { loadingPlanXml: false, planXmlError: undefined, planXml: result.xml, planXmlBytes: result.bytes })
  }

  /** 1-click Compare Plans… opening Varia's native Pixi PlanComparison document pre-loaded with both Query Store plans. */
  async comparePlans(documentId: string, leftPlanId?: number, rightPlanId?: number): Promise<string | undefined> {
    const doc = this.docs.get(documentId)
    if (!doc || !doc.detail || doc.selectedQueryId === undefined) return undefined
    const leftId = leftPlanId ?? doc.selectedPlanId
    const rightId = rightPlanId ?? doc.comparePlanId
    if (leftId === undefined || rightId === undefined || leftId === rightId) {
      this.deps.notifications?.notify({ severity: 'info', key: 'queryStore.compare.needTwo', message: 'Select two different plans to compare.' })
      return undefined
    }
    const leftPlan = doc.detail.plans.find(p => p.planId === leftId)
    const rightPlan = doc.detail.plans.find(p => p.planId === rightId)
    if (!leftPlan || !rightPlan) return undefined

    const [leftRes, rightRes] = await Promise.all([
      this.fetchPlanXml(documentId, doc.selectedQueryId, leftId),
      this.fetchPlanXml(documentId, doc.selectedQueryId, rightId)
    ])
    if ('error' in leftRes) {
      this.deps.notifications?.notify({ severity: 'error', key: 'queryStore.compare.failed', message: leftRes.error.message })
      return undefined
    }
    if ('error' in rightRes) {
      this.deps.notifications?.notify({ severity: 'error', key: 'queryStore.compare.failed', message: rightRes.error.message })
      return undefined
    }

    const leftInput = buildComparisonInput(doc.database, doc.serverLabel, doc.selectedQueryId, leftPlan, leftRes.xml)
    const rightInput = buildComparisonInput(doc.database, doc.serverLabel, doc.selectedQueryId, rightPlan, rightRes.xml)
    const title = `Compare Plans · #${leftId} vs #${rightId}`
    const tab = this.deps.documents.openCustom('planComparison', title, doc.connectionId, doc.database)
    this.comparisons.set(tab.id, { documentId: tab.id, title, inputs: [leftInput, rightInput] })
    this.emit()
    this.deps.documents.activate(tab.id)
    return tab.id
  }

  openSqlInQueryTab(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc || !doc.detail?.sqlText) return
    const header = `-- Query Store Query #${doc.detail.queryId}${doc.detail.objectName ? ` (${doc.detail.objectName})` : ''} · ${doc.database}\n`
    this.deps.documents.newQuery(header + doc.detail.sqlText, `Query ${doc.detail.queryId}.sql`, doc.connectionId, doc.database, false)
    this.deps.documents.focusActive()
  }

  // --- ActionService Script Drawer & Write Execution -------------------------------------------------------------------

  toggleScriptDrawer(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const open = !doc.script.open
    this.updateDoc(documentId, { script: { ...doc.script, open } })
    if (open && doc.selectedQueryId !== undefined && doc.selectedPlanId !== undefined && doc.script.content.state === 'idle') {
      const selectedPlan = doc.detail?.plans.find(p => p.planId === doc.selectedPlanId)
      const action: QueryStoreAction = selectedPlan?.isForcedPlan ? 'queryStoreUnforcePlan' : 'queryStoreForcePlan'
      void this.previewActionScript(documentId, action, doc.selectedQueryId, doc.selectedPlanId)
    }
  }

  resizeScriptDrawer(documentId: string, size: number): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const clamped = Math.max(0.15, Math.min(0.6, size))
    this.updateDoc(documentId, { script: { ...doc.script, size: clamped } })
  }

  async previewActionScript(documentId: string, action: QueryStoreAction, queryId: number, planId: number): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc) return
    this.updateDoc(documentId, {
      script: { ...doc.script, open: true, action, queryId, planId, content: { state: 'loading' }, notice: undefined }
    })
    const req = buildQueryStorePlanAction(action, doc.connectionId, doc.database, queryId, planId)
    const response = await this.api.scriptObjectAction(req)
    const latest = this.docs.get(documentId)
    if (!latest) return
    if (!response.ok) {
      this.updateDoc(documentId, {
        script: { ...latest.script, content: { state: 'failed', error: { message: response.error, code: response.code } } }
      })
      return
    }
    if (response.value.error || !response.value.text) {
      this.updateDoc(documentId, {
        script: { ...latest.script, content: { state: 'failed', error: { message: response.value.error?.message ?? 'Could not generate T-SQL script.', code: response.value.error?.code } } }
      })
      return
    }
    this.updateDoc(documentId, {
      script: { ...latest.script, content: { state: 'ready', text: response.value.text } }
    })
  }

  async deliverActionScript(documentId: string, destination: ScriptDestination): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.script.content.state !== 'ready') return
    const text = doc.script.content.text
    if (destination === 'newQuery') {
      this.deps.documents.newQuery(text, `QueryStore_Plan_${doc.script.planId ?? ''}.sql`, doc.connectionId, doc.database, false)
      this.deps.documents.focusActive()
      this.updateDoc(documentId, { script: { ...doc.script, notice: 'Opened in a new query tab.' } })
      return
    }
    if (destination === 'clipboard') {
      await this.api.writeClipboardText?.(text)
      this.updateDoc(documentId, { script: { ...doc.script, notice: 'Script copied to the clipboard.' } })
      return
    }
    if (destination === 'file' && this.deps.files) {
      await this.deps.files.saveCopy(`QueryStore_Plan_${doc.script.planId ?? ''}.sql`, text, 'sql')
      this.updateDoc(documentId, { script: { ...doc.script, notice: 'Saved script to file.' } })
    }
  }

  async executePlanAction(documentId: string, action: QueryStoreAction, queryId: number, planId: number): Promise<boolean> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.executingAction) return false
    this.updateDoc(documentId, { executingAction: true })
    try {
      const req = buildQueryStorePlanAction(action, doc.connectionId, doc.database, queryId, planId)
      const response = await this.api.executeObjectAction(req)
      if (!response.ok) {
        this.deps.notifications?.notify({ severity: 'error', key: `queryStore.action.${action}`, message: response.error })
        return false
      }
      if (response.value.error) {
        this.deps.notifications?.notify({ severity: 'error', key: `queryStore.action.${action}`, message: response.value.error.message })
        return false
      }
      const verb = action === 'queryStoreForcePlan' ? `Forced plan #${planId}` : action === 'queryStoreUnforcePlan' ? `Unforced plan #${planId}` : `Removed plan #${planId}`
      this.deps.notifications?.notify({ severity: 'info', key: `queryStore.action.${action}`, message: `${verb} for query #${queryId} in ${doc.database}.` })
      if (action === 'queryStoreRemovePlan') this.planXmlCache.get(documentId)?.delete(`${queryId}:${planId}`)
      await this.refresh(documentId)
      return true
    } finally {
      this.updateDoc(documentId, { executingAction: false })
    }
  }

  availableMetrics(documentId: string): readonly QueryStoreMetric[] {
    const doc = this.docs.get(documentId)
    if (!doc) return availableQueryStoreMetrics(17, 3)
    if (doc.capabilities) return doc.capabilities.supportsWaitStats ? availableQueryStoreMetrics(17, 3) : availableQueryStoreMetrics(13, 3)
    return availableQueryStoreMetrics(doc.serverMajor ?? 17, doc.engineEdition ?? 3)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.docs.keys()]) this.cancelDocumentRequests(id)
    for (const d of this.disposables) d.dispose()
    this.docs.clear()
    this.comparisons.clear()
    this.planXmlCache.clear()
    this.inFlight.clear()
    this.clearListeners()
  }
}
