import type { ApiResult } from '../../../shared/contracts'
import type { ActionExecuteRequest, ActionExecuteResult, ActionScriptRequest, ActionScriptResult } from '../../../shared/actions/schema'
import { environmentPreset } from '../../../shared/environments'
import { pageTitle } from '../../../shared/page-title'
import {
  availableQueryStoreMetrics,
  availableQueryStoreStatistics,
  availableQueryStoreWindows,
  queryStoreLimits,
  queryStoreMetricSpecs,
  supportsQueryStoreWaitStats,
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
import { findInWindows } from '../core/focus'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { NotificationService } from '../core/notifications'
import type { DocumentService } from '../services/documents'
import { CustomDocumentTargets, type FollowingDocumentTargetOptions } from '../services/custom-document-targets'
import type { ConnectionService } from '../services/connections'
import type { FileService } from '../services/files'
import type { GridViewState } from '../results/ResultsService'

/** Puts the focus in a dashboard: on its queries, or on its View while it has none to show. In a plan comparison: on its first plan. */
export function focusQueryStorePage(id: string): void { queryStoreFocus(findInWindows(`[data-query-store="${CSS.escape(id)}"], [data-plan-comparison="${CSS.escape(id)}"]`))?.focus() }
/** What takes it. A button only when it has neither a list nor a View. */
export const queryStoreFocus = (root: ParentNode | null | undefined): HTMLElement | null | undefined =>
  root?.querySelector<HTMLElement>('[role="grid"]') ?? root?.querySelector<HTMLElement>('select') ?? root?.querySelector<HTMLElement>('button:not(:disabled)')

export interface QueryStoreScriptState {
  readonly open: boolean
  readonly size: number
  /** Fits the drawer to its script lines (up to a cap) until the user drags or resizes it. */
  readonly autoSize?: boolean
  /** The plan's height from before the drawer opened, kept while it is open, with the size of the page it was measured in. */
  readonly keptPlan?: { readonly height: number; readonly pageWidth: number; readonly pageHeight: number }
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
  readonly disconnected?: boolean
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
  readonly awaitingPlanRefresh?: boolean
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
  readonly planXmlQueryId?: number
  readonly planXmlPlanId?: number
  readonly script: QueryStoreScriptState
  readonly lastRefreshedAt?: number
}

export interface PlanComparisonTabState {
  readonly documentId: string
  readonly connectionId: string
  readonly database: string
  readonly queryId: number
  readonly leftPlanId: number
  readonly rightPlanId: number
  readonly title: string
  readonly inputs: readonly [ComparisonInput, ComparisonInput]
  readonly bytes: number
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
  readonly documents: Pick<DocumentService, 'openCustom' | 'activate' | 'close' | 'newQuery' | 'focusActive' | 'registerProvider'> & Partial<Pick<DocumentService, 'get' | 'subscribe' | 'update'>>
  readonly connections: Pick<ConnectionService, 'getSnapshot'> & Partial<Pick<ConnectionService, 'subscribe'>>
  /** A live connection's durable target: what lets a page follow its server to a new connection. */
  readonly targetIdOf: FollowingDocumentTargetOptions['targetIdOf']
  readonly notifications?: Pick<NotificationService, 'notify'>
  readonly files?: Pick<FileService, 'saveCopy'>
  /** Puts the focus in a dashboard's or comparison's page. */
  readonly focus?: (id: string) => void
  readonly api?: QueryStoreBackendApi
  /** Optional cache byte limits for unit tests (defaults: 64 MiB total across all dashboards, 4 MiB max single cached plan). */
  readonly planCacheMaxBytes?: number
  readonly planCacheMaxEntryBytes?: number
}

type QueryStoreSlot = 'overview' | 'ranked' | 'detail' | 'planXml'

/** Global byte budget across all open Query Store dashboards and Plan Comparison tabs (64 MiB).
 *  Counts backend-reported UTF-8 bytes; JS strings hold UTF-16 code units (~2x heap bytes in V8 for ASCII Showplan XML). */
export const maxPlanXmlCacheBytes = 64 * 1024 * 1024
/** Plans larger than 4 MiB are rendered directly without being retained in the in-memory LRU cache. */
export const maxCacheablePlanXmlBytes = 4 * 1024 * 1024
const maxCachedPlansTotal = 128

interface CachedPlanEntry {
  readonly documentId: string
  readonly xml: string
  readonly bytes: number
}
const clearedPlanXml = {
  planXml: undefined,
  planXmlBytes: undefined,
  planXmlQueryId: undefined,
  planXmlPlanId: undefined,
  planXmlError: undefined
} as const

function defaultApi(): QueryStoreBackendApi {
  return {
    queryStoreQuery: params => window.varia.queryStoreQuery(params),
    cancelQueryStore: ids => window.varia.cancelQueryStore(ids),
    scriptObjectAction: params => window.varia.scriptObjectAction(params),
    executeObjectAction: params => window.varia.executeObjectAction(params),
    writeClipboardText: text => window.varia.writeClipboardText(text)
  }
}

function selectedScriptAction(doc: QueryStoreDocumentState): QueryStoreAction | undefined {
  if (doc.disconnected || doc.awaitingPlanRefresh || doc.view === 'overview' || doc.detailError || doc.detail?.queryId !== doc.selectedQueryId) return
  const plan = doc.detail?.plans.find(p => p.planId === doc.selectedPlanId)
  if (plan) return plan.isForcedPlan ? 'queryStoreUnforcePlan' : 'queryStoreForcePlan'
}

function matchesSelectedPlan(doc: QueryStoreDocumentState, action?: QueryStoreAction, queryId?: number, planId?: number): boolean {
  const selected = selectedScriptAction(doc)
  return !!selected && doc.selectedQueryId === queryId && doc.selectedPlanId === planId
    && (action === 'queryStoreRemovePlan' || action === selected)
}

function defaultScriptState(previous?: QueryStoreScriptState, awaitingPlanRefresh = false): QueryStoreScriptState {
  const message = awaitingPlanRefresh
    ? 'Plan changed. A successful refresh is required to preview its T-SQL.'
    : 'Select a query and plan to preview its T-SQL here, or use Script to reopen this drawer.'
  return { open: previous?.open ?? false, size: previous?.size ?? 0.28, autoSize: previous?.autoSize ?? true, ...previous?.keptPlan ? { keptPlan: previous.keptPlan } : {}, content: { state: 'idle', message } }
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

export function parseServerMajorVersion(version?: string): number | undefined {
  if (!version) return undefined
  const match = /^\s*(\d+)(?:\.|$)/.exec(version)
  if (!match) return undefined
  const parsed = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** Formats a Query Store metric value in the column header's fixed numeric unit (plain US-grouped decimal, no unit suffix)
 *  so LocalGrid sorts kind:'number' columns strictly by numeric value. */
export function formatQueryStoreNumericCell(metric: QueryStoreMetric, value: number): string {
  if (!Number.isFinite(value)) return '0'
  const spec = queryStoreMetricSpecs[metric]
  if (spec.unit === 'ms') return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (spec.unit === 'kb' || spec.unit === 'dop') return value.toLocaleString('en-US', { maximumFractionDigits: 1 })
  return Math.round(value).toLocaleString('en-US')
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

/** Where a page reads from. It can change that server's plans, so it always says which server it is. */
export const queryStoreSource = (serverLabel: string, database: string): string => `Query Store · ${serverLabel} / ${database}`
/** The tab's name, the page first as in every monitoring tab. A narrow tab cuts the page's words before the database and server (tabNameParts). */
export const queryStoreTitle = (serverLabel: string, database: string): string => pageTitle('Query Store', database, serverLabel)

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
    queryStoreSource(serverLabel, database),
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
  private readonly gridStates = new Map<string, GridViewState>()
  private readonly planXmlCache = new Map<string, CachedPlanEntry>()
  private planXmlCacheBytes = 0
  private comparisonXmlBytes = 0
  private readonly planCacheMaxBytes: number
  private readonly planCacheMaxEntryBytes: number
  private readonly inFlight = new Map<string, Set<string>>()
  private readonly slotRequests = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private readonly compareSeqs = new Map<string, number>()
  private readonly api: QueryStoreBackendApi
  private readonly disposables: Disposable[] = []
  private readonly targetBindings: CustomDocumentTargets
  private disposed = false

  constructor(private readonly deps: QueryStoreServiceDeps) {
    super({ documents: {}, comparisons: {} })
    this.targetBindings = new CustomDocumentTargets(deps)
    this.api = deps.api ?? defaultApi()
    this.planCacheMaxBytes = deps.planCacheMaxBytes ?? maxPlanXmlCacheBytes
    this.planCacheMaxEntryBytes = deps.planCacheMaxEntryBytes ?? maxCacheablePlanXmlBytes
    if (deps.connections.subscribe) {
      const stopConnections = deps.connections.subscribe(() => this.syncConnections())
      this.disposables.push({ dispose: stopConnections })
    }
    if (deps.documents.subscribe) {
      const stopDocuments = deps.documents.subscribe(() => this.followTabs())
      this.disposables.push({ dispose: stopDocuments })
    }
    const following = {
      follows: () => false,
      canFollowTarget: (id: string, targetId: string) => this.targetBindings.canFollowTarget(id, targetId),
      coalesceTarget: (id: string, from: string, to: string) => this.targetBindings.coalesceTarget(id, from, to)
    }
    this.disposables.push(
      deps.documents.registerProvider({
        kind: 'queryStore',
        inSaveAll: false,
        saves: false,
        save: async () => true,
        canClose: () => undefined,
        revision: () => 0,
        focus: id => deps.focus?.(id),
        closed: id => this.removeDocument(id),
        ...following
      }),
      deps.documents.registerProvider({
        kind: 'planComparison',
        inSaveAll: false,
        saves: false,
        save: async () => true,
        canClose: () => undefined,
        revision: () => 0,
        focus: id => deps.focus?.(id),
        closed: id => this.removeComparison(id),
        ...following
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
    let next: QueryStoreDocumentState = { ...current, ...patch }
    // Manual selection, ranked refresh and a change in forced state can all change the Script target.
    // Retire the old SQL (including in-flight requests) before publishing any new selection.
    const changed = current.awaitingPlanRefresh !== next.awaitingPlanRefresh
      || current.selectedQueryId !== next.selectedQueryId || current.selectedPlanId !== next.selectedPlanId
      || ((current.view !== next.view || current.detail !== next.detail || current.detailError !== next.detailError) && selectedScriptAction(current) !== selectedScriptAction(next))
    if (changed) {
      this.nextGen(documentId + ':script')
      next = { ...next, script: defaultScriptState(next.script, next.awaitingPlanRefresh) }
    }
    this.docs.set(documentId, next)
    this.emit()
    if (changed && next.script.open) this.previewSelectedPlan(documentId)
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

  private cancelIds(ids: readonly string[]): void {
    if (ids.length === 0 || !this.api.cancelQueryStore) return
    const batchSize = queryStoreLimits.maxCancelIds
    for (let i = 0; i < ids.length; i += batchSize) {
      void Promise.resolve(this.api.cancelQueryStore(ids.slice(i, i + batchSize))).catch(() => {})
    }
  }

  private trackRequest(documentId: string, requestId: string): () => void {
    let set = this.inFlight.get(documentId)
    if (!set) { set = new Set(); this.inFlight.set(documentId, set) }
    set.add(requestId)
    return () => { this.inFlight.get(documentId)?.delete(requestId) }
  }

  private beginSlotRequest(documentId: string, slot: QueryStoreSlot): { readonly requestId: string; readonly untrack: () => void } {
    const slotKey = `${documentId}:${slot}`
    const previous = this.slotRequests.get(slotKey)
    if (previous) {
      this.slotRequests.delete(slotKey)
      this.inFlight.get(documentId)?.delete(previous)
      this.cancelIds([previous])
    }
    const requestId = crypto.randomUUID()
    this.slotRequests.set(slotKey, requestId)
    const untrackSet = this.trackRequest(documentId, requestId)
    return {
      requestId,
      untrack: () => {
        untrackSet()
        if (this.slotRequests.get(slotKey) === requestId) this.slotRequests.delete(slotKey)
      }
    }
  }

  private cancelSlot(documentId: string, slot: QueryStoreSlot): void {
    const slotKey = `${documentId}:${slot}`
    const active = this.slotRequests.get(slotKey)
    if (!active) return
    this.slotRequests.delete(slotKey)
    this.inFlight.get(documentId)?.delete(active)
    this.cancelIds([active])
  }

  private cancelDocumentRequests(documentId: string): void {
    const ids = [...(this.inFlight.get(documentId) ?? [])]
    this.inFlight.get(documentId)?.clear()
    const prefix = documentId + ':'
    for (const key of [...this.slotRequests.keys()]) {
      if (key.startsWith(prefix)) this.slotRequests.delete(key)
    }
    if (ids.length > 0) this.cancelIds(ids)
  }

  private invalidateDocumentGenerations(documentId: string): void {
    for (const slot of ['overview', 'ranked', 'detail', 'planXml', 'script'] as const) {
      this.nextGen(`${documentId}:${slot}`)
    }
    this.compareSeqs.set(documentId, (this.compareSeqs.get(documentId) ?? 0) + 1)
  }

  private evictDocumentPlanCache(documentId: string): void {
    for (const [key, entry] of [...this.planXmlCache.entries()]) {
      if (entry.documentId === documentId) {
        this.planXmlCache.delete(key)
        this.planXmlCacheBytes = Math.max(0, this.planXmlCacheBytes - entry.bytes)
      }
    }
  }

  private evictPlanCacheEntry(documentId: string, queryId: number, planId: number): void {
    const key = `${documentId}:${queryId}:${planId}`
    const existing = this.planXmlCache.get(key)
    if (!existing) return
    this.planXmlCache.delete(key)
    this.planXmlCacheBytes = Math.max(0, this.planXmlCacheBytes - existing.bytes)
  }

  private evictPlanCacheToBudget(incomingBytes = 0): void {
    while (
      this.planXmlCache.size > 0
      && (this.planXmlCacheBytes + this.comparisonXmlBytes + incomingBytes > this.planCacheMaxBytes
        || (incomingBytes > 0 && this.planXmlCache.size >= maxCachedPlansTotal))
    ) {
      const oldestKey = this.planXmlCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.planXmlCache.get(oldestKey)
      this.planXmlCache.delete(oldestKey)
      if (oldest) this.planXmlCacheBytes = Math.max(0, this.planXmlCacheBytes - oldest.bytes)
    }
  }

  private putPlanCacheEntry(documentId: string, queryId: number, planId: number, xml: string, bytes: number): void {
    if (bytes > this.planCacheMaxEntryBytes || this.comparisonXmlBytes + bytes > this.planCacheMaxBytes) return
    const key = `${documentId}:${queryId}:${planId}`
    const existing = this.planXmlCache.get(key)
    if (existing) {
      this.planXmlCache.delete(key)
      this.planXmlCacheBytes = Math.max(0, this.planXmlCacheBytes - existing.bytes)
    }
    this.evictPlanCacheToBudget(bytes)
    this.planXmlCache.set(key, { documentId, xml, bytes })
    this.planXmlCacheBytes += bytes
  }

  /** Total UTF-8 bytes currently retained in the cross-document Showplan XML LRU cache. */
  get cachedPlanXmlBytes(): number {
    return this.planXmlCacheBytes
  }

  /** Total UTF-8 bytes retained across both the Showplan XML LRU cache and open Plan Comparison tabs. */
  get retainedPlanXmlBytes(): number {
    return this.planXmlCacheBytes + this.comparisonXmlBytes
  }

  /** Live check of whether the dashboard's connection is currently tagged Production (mirrors JobActivityService.isProduction). */
  isProduction(documentId: string): boolean {
    const doc = this.docs.get(documentId)
    if (!doc) return false
    const conn = this.deps.connections.getSnapshot().find(c => c.id === doc.connectionId)
    return isProductionTarget(conn?.environment ?? doc.environment)
  }

  /** Keep the dashboard's choices, but invalidate old reads, cached plans and scripts before refreshing live tabs. */
  databaseRenamed(connections: ReadonlySet<string>, database: string, newName: string): void {
    let changed = false
    for (const [id, doc] of this.docs) {
      if (!connections.has(doc.connectionId) || doc.database !== database) continue
      this.docs.set(id, { ...this.detach(doc), database: newName })
      this.deps.documents.update?.(id, { database: newName, name: queryStoreTitle(doc.serverLabel, newName) })
      changed = true
    }
    // Plan comparisons keep the provenance of the captured XML. Their live tab context follows the database.
    for (const [id, comparison] of this.comparisons) {
      if (!connections.has(comparison.connectionId) || comparison.database !== database) continue
      this.comparisons.set(id, { ...comparison, database: newName })
      this.deps.documents.update?.(id, { database: newName })
      changed = true
    }
    if (changed) { this.emit(); this.syncConnections() }
  }

  /** A reconnect moved a page's tab to a new connection of its server: read from that one. The rest is as after a loss. */
  private followTabs(): void {
    if (this.disposed) return
    const moved = (id: string, current: string) => {
      const next = this.deps.documents.get?.(id)?.connectionId
      return next && next !== current && this.targetBindings.matchesConnection(id, next) ? next : undefined
    }
    let changed = false
    for (const [id, comparison] of this.comparisons) {
      const connectionId = moved(id, comparison.connectionId)
      if (!connectionId) continue
      this.comparisons.set(id, { ...comparison, connectionId })
      changed = true
    }
    let reconnected = false
    for (const [id, doc] of this.docs) {
      const connectionId = moved(id, doc.connectionId)
      if (!connectionId) continue
      this.docs.set(id, { ...this.detach(doc), connectionId })
      changed = reconnected = true
    }
    if (changed) this.emit()
    if (reconnected) this.syncConnections()
  }

  /** A page whose connection is gone: what it was reading is stopped, and what it shows stays. */
  private detach(doc: QueryStoreDocumentState): QueryStoreDocumentState {
    this.cancelDocumentRequests(doc.documentId)
    this.invalidateDocumentGenerations(doc.documentId)
    this.evictDocumentPlanCache(doc.documentId)
    return {
      ...doc,
      disconnected: true,
      script: { ...defaultScriptState(doc.script), open: false },
      loadingOverview: false,
      loadingRanked: false,
      loadingDetail: false,
      loadingPlanXml: false,
      capabilities: doc.capabilities ? { ...doc.capabilities, canWrite: false, writeBlockedReason: 'Connection lost.' } : undefined
    }
  }

  private syncConnections(): void {
    if (this.disposed || this.docs.size === 0) return
    const live = new Map(this.deps.connections.getSnapshot().map(c => [c.id, c]))
    let changed = false
    const reconnected: string[] = []
    for (const [docId, doc] of this.docs) {
      const conn = live.get(doc.connectionId)
      const isLost = !conn || !!conn.lost || (!!conn.lifecycle && conn.lifecycle.state !== 'connected')
      if (isLost && !doc.disconnected) {
        this.docs.set(docId, { ...this.detach(doc), environment: conn?.environment ?? doc.environment })
        changed = true
      } else if (!isLost && doc.disconnected) {
        this.docs.set(docId, {
          ...doc,
          environment: conn.environment,
          disconnected: false,
          overviewError: undefined,
          capabilities: undefined,
          serverMajor: parseServerMajorVersion(conn.productVersion ?? conn.serverVersion) ?? doc.serverMajor,
          engineEdition: conn.engineEdition ?? doc.engineEdition
        })
        reconnected.push(docId)
        changed = true
      } else if (conn && conn.environment !== doc.environment) {
        this.docs.set(docId, { ...doc, environment: conn.environment })
        changed = true
      }
    }
    if (changed) this.emit()
    for (const docId of reconnected) void this.refresh(docId)
  }

  /** Persistent LocalGrid state per Query Store document (sort, filters, widths, scroll). */
  gridState(documentId: string): GridViewState {
    let state = this.gridStates.get(documentId)
    if (!state) this.gridStates.set(documentId, state = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })
    return state
  }

  private removeDocument(documentId: string): void {
    this.cancelDocumentRequests(documentId)
    this.invalidateDocumentGenerations(documentId)
    this.docs.delete(documentId)
    this.gridStates.delete(documentId)
    this.targetBindings.forget(documentId)
    this.evictDocumentPlanCache(documentId)
    this.inFlight.delete(documentId)
    this.compareSeqs.delete(documentId)
    this.emit()
  }

  private removeComparison(documentId: string): void {
    this.targetBindings.forget(documentId)
    const existing = this.comparisons.get(documentId)
    if (existing) {
      this.comparisons.delete(documentId)
      this.comparisonXmlBytes = Math.max(0, this.comparisonXmlBytes - existing.bytes)
    }
    this.emit()
  }

  /** Opens or focuses the Query Store Dashboard for `(connectionId, database)` on the chosen view.
   *  Compares database names verbatim so case-sensitive collations keep distinct databases in separate tabs. */
  open(connectionId: string, database: string, view: QueryStoreView = 'regressed'): string {
    for (const existing of this.docs.values()) {
      if (existing.connectionId === connectionId && existing.database === database) {
        this.deps.documents.activate(existing.documentId)
        if (existing.view !== view) this.setView(existing.documentId, view)
        return existing.documentId
      }
    }
    const conn = this.deps.connections.getSnapshot().find(c => c.id === connectionId)
    const serverLabel = conn?.displayName || conn?.server || 'SQL Server'
    const serverMajor = parseServerMajorVersion(conn?.productVersion ?? conn?.serverVersion)
    const engineEdition = conn?.engineEdition
    const doc = this.deps.documents.openCustom('queryStore', queryStoreTitle(serverLabel, database), connectionId, database)
    this.targetBindings.bind(doc.id, connectionId)
    const state: QueryStoreDocumentState = {
      documentId: doc.id,
      connectionId,
      serverLabel,
      database,
      environment: conn?.environment,
      serverMajor,
      engineEdition,
      disconnected: Boolean(conn && (conn.lost || (conn.lifecycle && conn.lifecycle.state !== 'connected'))),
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

  private canQueryStoreData(doc: QueryStoreDocumentState): boolean {
    return !doc.disconnected && !doc.overviewError && doc.options?.actualState !== 0
  }

  setView(documentId: string, view: QueryStoreView): void {
    const current = this.docs.get(documentId)
    if (!current) return
    const allowedWindows = availableQueryStoreWindows(view)
    const nextWindow = allowedWindows.includes(current.window) ? current.window : '7d'
    const doc = this.updateDoc(documentId, { view, window: nextWindow })
    if (!doc) return
    if (view === 'overview') void this.loadOverview(documentId)
    else if (this.canQueryStoreData(doc)) void this.loadRanked(documentId)
  }

  setWindow(documentId: string, window: QueryStoreWindow): void {
    const current = this.docs.get(documentId)
    if (!current) return
    if (!this.availableWindows(documentId).includes(window)) return
    const doc = this.updateDoc(documentId, { window })
    if (!doc || !this.canQueryStoreData(doc)) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    else if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setMetric(documentId: string, metric: QueryStoreMetric): void {
    const current = this.docs.get(documentId)
    if (!current) return
    if (!this.availableMetrics(documentId).includes(metric)) return
    const allowedStats = availableQueryStoreStatistics(metric)
    const nextStatistic = allowedStats.includes(current.statistic) ? current.statistic : 'avg'
    const doc = this.updateDoc(documentId, { metric, statistic: nextStatistic })
    if (!doc || !this.canQueryStoreData(doc)) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    else if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setStatistic(documentId: string, statistic: QueryStoreStatistic): void {
    const current = this.docs.get(documentId)
    if (!current) return
    if (!this.availableStatistics(documentId).includes(statistic)) return
    const doc = this.updateDoc(documentId, { statistic })
    if (!doc || !this.canQueryStoreData(doc)) return
    if (doc.view !== 'overview') void this.loadRanked(documentId)
    else if (doc.selectedQueryId !== undefined) void this.loadDetail(documentId, doc.selectedQueryId)
  }

  setSearchText(documentId: string, searchText: string): void {
    this.updateDoc(documentId, { searchText })
  }

  submitTrackedSearch(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const next = doc.view !== 'tracked' ? this.updateDoc(documentId, { view: 'tracked' }) : doc
    if (next && this.canQueryStoreData(next)) void this.loadRanked(documentId)
  }

  async refresh(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected) return
    await this.loadOverview(documentId)
    const latest = this.docs.get(documentId)
    if (!latest || latest.disconnected || latest.database !== doc.database || latest.overviewError || latest.options?.actualState === 0) return
    if (latest.view !== 'overview') await this.loadRanked(documentId)
    else if (latest.selectedQueryId !== undefined) await this.loadDetail(documentId, latest.selectedQueryId)
  }

  async loadOverview(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected) return
    const gen = this.nextGen(documentId + ':overview')
    const { requestId, untrack } = this.beginSlotRequest(documentId, 'overview')
    this.updateDoc(documentId, { loadingOverview: true, overviewError: undefined })
    try {
      let response: ApiResult<QueryStoreQueryResult>
      try {
        response = await this.api.queryStoreQuery({
          connectionId: doc.connectionId,
          requestId,
          database: doc.database,
          operation: 'overview'
        })
      } catch (failure) {
        response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not load Query Store overview.' }
      }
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
      const isOff = data.options?.actualState === 0
      if (isOff) {
        this.nextGen(documentId + ':ranked')
        this.nextGen(documentId + ':detail')
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'ranked')
        this.cancelSlot(documentId, 'detail')
        this.cancelSlot(documentId, 'planXml')
      }
      this.updateDoc(documentId, {
        loadingOverview: false,
        overviewError: undefined,
        options: data.options,
        capabilities: data.capabilities,
        summary: data.summary,
        metric: nextMetric,
        lastRefreshedAt: Date.now(),
        ...(isOff ? {
          awaitingPlanRefresh: undefined,
          rankedError: undefined,
          rows: [],
          rowsTruncated: false,
          selectedQueryId: undefined,
          loadingRanked: false,
          loadingDetail: false,
          loadingPlanXml: false,
          detail: undefined,
          detailError: undefined,
          selectedPlanId: undefined,
          comparePlanId: undefined,
          ...clearedPlanXml
        } : {})
      })
    } finally {
      untrack()
    }
  }

  async loadRanked(documentId: string): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected) return
    const gen = this.nextGen(documentId + ':ranked')
    const { requestId, untrack } = this.beginSlotRequest(documentId, 'ranked')
    this.updateDoc(documentId, { loadingRanked: true, rankedError: undefined })
    try {
      const trimmed = doc.searchText.trim()
      const parsedId = doc.view === 'tracked' && /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : undefined
      const queryId = parsedId !== undefined && Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : undefined
      const searchText = doc.view === 'tracked' && queryId === undefined && trimmed.length > 0 ? trimmed : undefined
      let response: ApiResult<QueryStoreQueryResult>
      try {
        response = await this.api.queryStoreQuery({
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
      } catch (failure) {
        response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not load Query Store queries.' }
      }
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
        this.nextGen(documentId + ':detail')
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'detail')
        this.cancelSlot(documentId, 'planXml')
        this.updateDoc(documentId, {
          loadingRanked: false,
          rankedError: data.error,
          rows: [],
          rowsTruncated: false,
          selectedQueryId: undefined,
          loadingDetail: false,
          loadingPlanXml: false,
          detail: undefined,
          detailError: undefined,
          selectedPlanId: undefined,
          comparePlanId: undefined,
          ...clearedPlanXml
        })
        return
      }
      const rows = data.rows ?? []
      const current = this.docs.get(documentId)
      const stillSelected = current?.selectedQueryId !== undefined && rows.some(r => r.queryId === current.selectedQueryId)
      const nextSelected = stillSelected ? current!.selectedQueryId : rows[0]?.queryId
      const selectionChanged = nextSelected !== current?.selectedQueryId
      if (nextSelected === undefined || selectionChanged) {
        this.nextGen(documentId + ':detail')
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'detail')
        this.cancelSlot(documentId, 'planXml')
      }
      this.updateDoc(documentId, {
        loadingRanked: false,
        rankedError: undefined,
        rows,
        rowsTruncated: !!data.truncated,
        selectedQueryId: nextSelected,
        lastRefreshedAt: Date.now(),
        // The old query's plan state is discarded. An empty list will never request fresh detail.
        ...(nextSelected === undefined || selectionChanged ? {
          awaitingPlanRefresh: undefined,
          loadingDetail: false,
          loadingPlanXml: false,
          detail: undefined,
          detailError: undefined,
          selectedPlanId: undefined,
          comparePlanId: undefined,
          ...clearedPlanXml
        } : {})
      })
      if (nextSelected !== undefined) void this.loadDetail(documentId, nextSelected)
    } finally {
      untrack()
    }
  }

  selectQuery(documentId: string, queryId: number): void {
    const doc = this.docs.get(documentId)
    if (!doc || doc.selectedQueryId === queryId) return
    this.nextGen(documentId + ':detail')
    this.nextGen(documentId + ':planXml')
    this.cancelSlot(documentId, 'detail')
    this.cancelSlot(documentId, 'planXml')
    this.updateDoc(documentId, {
      selectedQueryId: queryId,
      awaitingPlanRefresh: undefined,
      loadingPlanXml: false,
      detail: undefined,
      detailError: undefined,
      selectedPlanId: undefined,
      comparePlanId: undefined,
      ...clearedPlanXml
    })
    void this.loadDetail(documentId, queryId)
  }

  async loadDetail(documentId: string, queryId: number): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected) return
    const gen = this.nextGen(documentId + ':detail')
    const { requestId, untrack } = this.beginSlotRequest(documentId, 'detail')
    this.updateDoc(documentId, { loadingDetail: true, detailError: undefined })
    try {
      let response: ApiResult<QueryStoreQueryResult>
      try {
        response = await this.api.queryStoreQuery({
          connectionId: doc.connectionId,
          requestId,
          database: doc.database,
          operation: 'detail',
          window: doc.window,
          metric: doc.metric,
          statistic: doc.statistic,
          queryId
        })
      } catch (failure) {
        response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not load query detail.' }
      }
      if (!this.isCurrentGen(documentId + ':detail', gen)) return
      if (!response.ok) {
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'planXml')
        this.updateDoc(documentId, {
          loadingDetail: false,
          loadingPlanXml: false,
          detailError: { code: 'SQL_ERROR', message: response.error, retryable: true },
          ...clearedPlanXml
        })
        return
      }
      const data = response.value
      if (data.error || !data.detail) {
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'planXml')
        this.updateDoc(documentId, {
          loadingDetail: false,
          loadingPlanXml: false,
          detailError: data.error ?? { code: 'NOT_FOUND', message: 'Query detail unavailable.', retryable: false },
          detail: undefined,
          selectedPlanId: undefined,
          comparePlanId: undefined,
          ...clearedPlanXml
        })
        return
      }
      const plans = data.detail.plans
      const current = this.docs.get(documentId)
      const keepSelected = current?.selectedPlanId !== undefined && plans.some(p => p.planId === current.selectedPlanId)
      const selectedPlanId = keepSelected ? current!.selectedPlanId : plans[0]?.planId
      const comparePlanId = plans.find(p => p.planId !== selectedPlanId)?.planId
      const planXmlMatches = selectedPlanId !== undefined
        && current?.planXml !== undefined
        && current.planXmlQueryId === queryId
        && current.planXmlPlanId === selectedPlanId
      if (!planXmlMatches) {
        this.nextGen(documentId + ':planXml')
        this.cancelSlot(documentId, 'planXml')
      }
      this.updateDoc(documentId, {
        loadingDetail: false,
        detailError: undefined,
        detail: data.detail,
        awaitingPlanRefresh: undefined,
        selectedPlanId,
        comparePlanId,
        ...(!planXmlMatches ? { loadingPlanXml: false, ...clearedPlanXml } : {})
      })
      if (selectedPlanId !== undefined && !planXmlMatches) void this.loadPlanXml(documentId, queryId, selectedPlanId)
    } finally {
      untrack()
    }
  }

  selectPlan(documentId: string, planId: number): void {
    const doc = this.docs.get(documentId)
    if (!doc || doc.selectedQueryId === undefined) return
    const plans = doc.detail?.plans ?? []
    const comparePlanId = doc.comparePlanId === planId ? plans.find(p => p.planId !== planId)?.planId : doc.comparePlanId
    const planXmlMatches = doc.planXml !== undefined && doc.planXmlQueryId === doc.selectedQueryId && doc.planXmlPlanId === planId
    if (!planXmlMatches) {
      this.nextGen(documentId + ':planXml')
      this.cancelSlot(documentId, 'planXml')
    }
    this.updateDoc(documentId, {
      selectedPlanId: planId,
      comparePlanId,
      ...(!planXmlMatches ? { loadingPlanXml: false, ...clearedPlanXml } : {})
    })
    if (!planXmlMatches) void this.loadPlanXml(documentId, doc.selectedQueryId, planId)
  }

  setComparePlan(documentId: string, planId: number | undefined): void {
    this.updateDoc(documentId, { comparePlanId: planId })
  }

  private async fetchPlanXml(
    documentId: string,
    queryId: number,
    planId: number,
    slot?: 'planXml'
  ): Promise<{ xml: string; bytes: number } | { error: QueryStoreError }> {
    const doc = this.docs.get(documentId)
    if (!doc) return { error: { code: 'NOT_FOUND', message: 'Document closed.', retryable: false } }
    if (doc.disconnected) return { error: { code: 'CONNECTION_LOST', message: 'Connection lost.', retryable: true } }
    const key = `${documentId}:${queryId}:${planId}`
    const hit = this.planXmlCache.get(key)
    if (hit) {
      // Refresh LRU recency.
      this.planXmlCache.delete(key)
      this.planXmlCache.set(key, hit)
      return { xml: hit.xml, bytes: hit.bytes }
    }

    const { requestId, untrack } = slot
      ? this.beginSlotRequest(documentId, slot)
      : (() => { const id = crypto.randomUUID(); return { requestId: id, untrack: this.trackRequest(documentId, id) } })()
    try {
      let response: ApiResult<QueryStoreQueryResult>
      try {
        response = await this.api.queryStoreQuery({
          connectionId: doc.connectionId,
          requestId,
          database: doc.database,
          operation: 'planXml',
          queryId,
          planId
        })
      } catch (failure) {
        response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not load plan XML.' }
      }
      if (!response.ok) return { error: { code: 'SQL_ERROR', message: response.error, retryable: true } }
      if (response.value.error || !response.value.plan) {
        return { error: response.value.error ?? { code: 'NOT_FOUND', message: 'Plan XML was not found.', retryable: false } }
      }
      const value = { xml: response.value.plan.planXml, bytes: response.value.plan.xmlBytes }
      if (!this.disposed && this.docs.has(documentId) && !this.docs.get(documentId)?.disconnected) {
        this.putPlanCacheEntry(documentId, queryId, planId, value.xml, value.bytes)
      }
      return value
    } finally {
      untrack()
    }
  }

  async loadPlanXml(documentId: string, queryId: number, planId: number): Promise<void> {
    const gen = this.nextGen(documentId + ':planXml')
    this.updateDoc(documentId, { loadingPlanXml: true, ...clearedPlanXml })
    const result = await this.fetchPlanXml(documentId, queryId, planId, 'planXml')
    if (!this.isCurrentGen(documentId + ':planXml', gen)) return
    if ('error' in result) {
      this.updateDoc(documentId, { loadingPlanXml: false, ...clearedPlanXml, planXmlError: result.error })
      return
    }
    this.updateDoc(documentId, {
      loadingPlanXml: false,
      planXmlError: undefined,
      planXml: result.xml,
      planXmlBytes: result.bytes,
      planXmlQueryId: queryId,
      planXmlPlanId: planId
    })
  }

  private findOpenComparison(
    connectionId: string,
    database: string,
    queryId: number,
    leftPlanId: number,
    rightPlanId: number
  ): PlanComparisonTabState | undefined {
    let pruned = false
    let match: PlanComparisonTabState | undefined
    for (const [id, existing] of [...this.comparisons.entries()]) {
      if (this.deps.documents.get && !this.deps.documents.get(id)) {
        this.comparisons.delete(id)
        this.comparisonXmlBytes = Math.max(0, this.comparisonXmlBytes - existing.bytes)
        pruned = true
        continue
      }
      if (
        !match
        && existing.connectionId === connectionId
        && existing.database === database
        && existing.queryId === queryId
        && existing.leftPlanId === leftPlanId
        && existing.rightPlanId === rightPlanId
      ) {
        match = existing
      }
    }
    if (pruned) this.emit()
    return match
  }

  /** 1-click Compare Plans… opening Varia's native Pixi PlanComparison document pre-loaded with both Query Store plans. */
  async comparePlans(documentId: string, leftPlanId?: number, rightPlanId?: number): Promise<string | undefined> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected || !doc.detail || doc.selectedQueryId === undefined) return undefined
    const leftId = leftPlanId ?? doc.selectedPlanId
    const rightId = rightPlanId ?? doc.comparePlanId
    if (leftId === undefined || rightId === undefined || leftId === rightId) {
      this.deps.notifications?.notify({ severity: 'info', key: 'queryStore.compare.needTwo', message: 'Select two different plans to compare.' })
      return undefined
    }
    const leftPlan = doc.detail.plans.find(p => p.planId === leftId)
    const rightPlan = doc.detail.plans.find(p => p.planId === rightId)
    if (!leftPlan || !rightPlan) return undefined

    const { connectionId, database, selectedQueryId } = doc
    const explicitPlans = leftPlanId !== undefined || rightPlanId !== undefined
    const existingBeforeFetch = this.findOpenComparison(connectionId, database, selectedQueryId, leftId, rightId)
    if (existingBeforeFetch) {
      this.deps.documents.activate(existingBeforeFetch.documentId)
      return existingBeforeFetch.documentId
    }

    const seq = (this.compareSeqs.get(documentId) ?? 0) + 1
    this.compareSeqs.set(documentId, seq)
    const stillCurrent = (): QueryStoreDocumentState | undefined => {
      if (this.disposed || this.compareSeqs.get(documentId) !== seq) return undefined
      const current = this.docs.get(documentId)
      if (
        !current
        || current.disconnected
        || current.connectionId !== connectionId
        || current.database !== database
        || current.selectedQueryId !== selectedQueryId
        || (!explicitPlans && (current.selectedPlanId !== leftId || current.comparePlanId !== rightId))
      ) return undefined
      return current
    }

    let leftRes: Awaited<ReturnType<QueryStoreService['fetchPlanXml']>>
    let rightRes: Awaited<ReturnType<QueryStoreService['fetchPlanXml']>>
    try {
      ;[leftRes, rightRes] = await Promise.all([
        this.fetchPlanXml(documentId, selectedQueryId, leftId),
        this.fetchPlanXml(documentId, selectedQueryId, rightId)
      ])
    } catch (error) {
      if (stillCurrent()) {
        const message = error instanceof Error && error.message ? error.message : 'Could not load plans for comparison.'
        this.deps.notifications?.notify({ severity: 'error', key: 'queryStore.compare.failed', message })
      }
      return undefined
    }
    const liveDoc = stillCurrent()
    if (!liveDoc) return undefined
    if ('error' in leftRes) {
      this.deps.notifications?.notify({ severity: 'error', key: 'queryStore.compare.failed', message: leftRes.error.message })
      return undefined
    }
    if ('error' in rightRes) {
      this.deps.notifications?.notify({ severity: 'error', key: 'queryStore.compare.failed', message: rightRes.error.message })
      return undefined
    }

    const existingAfterFetch = this.findOpenComparison(connectionId, database, selectedQueryId, leftId, rightId)
    if (existingAfterFetch) {
      this.deps.documents.activate(existingAfterFetch.documentId)
      return existingAfterFetch.documentId
    }

    const bytes = leftRes.bytes + rightRes.bytes
    if (this.comparisonXmlBytes + bytes > this.planCacheMaxBytes) {
      this.deps.notifications?.notify({
        severity: 'warning',
        key: 'queryStore.compare.budgetExceeded',
        message: 'Opening this Plan Comparison would exceed the 64 MiB Query Store Showplan budget. Close an open Plan Comparison tab and try again.'
      })
      return undefined
    }

    const leftInput = buildComparisonInput(database, liveDoc.serverLabel, selectedQueryId, leftPlan, leftRes.xml)
    const rightInput = buildComparisonInput(database, liveDoc.serverLabel, selectedQueryId, rightPlan, rightRes.xml)
    const title = pageTitle('Compare Plans', `#${leftId} vs #${rightId}`)
    const tab = this.deps.documents.openCustom('planComparison', title, connectionId, database)
    this.targetBindings.bind(tab.id, connectionId)
    this.comparisons.set(tab.id, {
      documentId: tab.id,
      connectionId,
      database,
      queryId: selectedQueryId,
      leftPlanId: leftId,
      rightPlanId: rightId,
      title,
      inputs: [leftInput, rightInput],
      bytes
    })
    this.comparisonXmlBytes += bytes
    this.evictPlanCacheToBudget()
    this.emit()
    this.deps.documents.activate(tab.id)
    return tab.id
  }

  openSqlInQueryTab(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc || !doc.detail?.sqlText) return
    const truncationNote = doc.detail.sqlTruncated
      ? `-- NOTE: SQL text was truncated at ${queryStoreLimits.maxSqlTextChars.toLocaleString('en-US')} characters by Query Store Dashboard.\n`
      : ''
    const header = `-- Query Store Query #${doc.detail.queryId}${doc.detail.objectName ? ` (${doc.detail.objectName})` : ''} · ${doc.database}\n${truncationNote}`
    this.deps.documents.newQuery(header + doc.detail.sqlText, `Query ${doc.detail.queryId}.sql`, doc.connectionId, doc.database, false)
    this.deps.documents.focusActive()
    if (doc.detail.sqlTruncated) {
      this.deps.notifications?.notify({
        severity: 'info',
        key: 'queryStore.openSql.truncated',
        message: `Query #${doc.detail.queryId} SQL text was truncated at ${queryStoreLimits.maxSqlTextChars.toLocaleString('en-US')} characters.`
      })
    }
  }

  // --- ActionService Script Drawer & Write Execution -------------------------------------------------------------------

  toggleScriptDrawer(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const open = !doc.script.open
    this.updateDoc(documentId, { script: { ...doc.script, open } })
    if (open) this.previewSelectedPlan(documentId)
  }

  private previewSelectedPlan(documentId: string): void {
    const doc = this.docs.get(documentId)
    if (!doc || doc.selectedQueryId === undefined || doc.selectedPlanId === undefined || doc.script.content.state !== 'idle') return
    const action = selectedScriptAction(doc)
    if (action) void this.previewActionScript(documentId, action, doc.selectedQueryId, doc.selectedPlanId)
  }

  resizeScriptDrawer(documentId: string, size: number): void {
    const doc = this.docs.get(documentId)
    if (!doc) return
    const clamped = Math.max(0.15, Math.min(0.6, size))
    this.updateDoc(documentId, { script: { ...doc.script, size: clamped, autoSize: false, keptPlan: undefined } })
  }

  /** Holds the plan at a height while the drawer is open, or lets it go. Kept here because a tab switch unmounts the page. */
  keepPlanHeight(documentId: string, keptPlan: QueryStoreScriptState['keptPlan']): void {
    const doc = this.docs.get(documentId)
    if (doc && doc.script.keptPlan !== keptPlan) this.updateDoc(documentId, { script: { ...doc.script, keptPlan } })
  }

  async previewActionScript(documentId: string, action: QueryStoreAction, queryId: number, planId: number): Promise<void> {
    const doc = this.docs.get(documentId)
    if (!doc || !matchesSelectedPlan(doc, action, queryId, planId)) return
    const gen = this.nextGen(documentId + ':script')
    this.updateDoc(documentId, {
      script: { ...doc.script, open: true, action, queryId, planId, content: { state: 'loading' }, notice: undefined }
    })
    const req = buildQueryStorePlanAction(action, doc.connectionId, doc.database, queryId, planId)
    let response: ApiResult<ActionScriptResult>
    try {
      response = await this.api.scriptObjectAction(req)
    } catch (failure) {
      response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not generate T-SQL script.' }
    }
    if (!this.isCurrentGen(documentId + ':script', gen)) return
    const latest = this.docs.get(documentId)
    if (!latest) return
    if (!response.ok) {
      this.updateDoc(documentId, {
        script: { ...latest.script, content: { state: 'failed', error: { message: response.error, code: response.code } } }
      })
      return
    }
    if (response.value.error || !response.value.text || response.value.database !== latest.database) {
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
    if (!doc || doc.script.content.state !== 'ready' || !matchesSelectedPlan(doc, doc.script.action, doc.script.queryId, doc.script.planId)) return
    const text = doc.script.content.text
    if (destination === 'newQuery') {
      this.deps.documents.newQuery(text, `QueryStore_Plan_${doc.script.planId ?? ''}.sql`, doc.connectionId, doc.database, false)
      this.deps.documents.focusActive()
      const latest = this.docs.get(documentId)
      if (latest && latest.script.content.state === 'ready' && latest.script.content.text === text) {
        this.updateDoc(documentId, { script: { ...latest.script, notice: 'Opened in a new query tab.' } })
      }
      return
    }
    if (destination === 'clipboard') {
      if (!this.api.writeClipboardText) return
      let res: ApiResult<unknown> | undefined
      try {
        res = await this.api.writeClipboardText(text)
      } catch {
        return
      }
      if (res && !res.ok) return
      const latest = this.docs.get(documentId)
      if (latest && latest.script.content.state === 'ready' && latest.script.content.text === text) {
        this.updateDoc(documentId, { script: { ...latest.script, notice: 'Script copied to the clipboard.' } })
      }
      return
    }
    if (destination === 'file' && this.deps.files) {
      let saved: unknown
      try {
        saved = await this.deps.files.saveCopy(`QueryStore_Plan_${doc.script.planId ?? ''}.sql`, text, 'sql')
      } catch {
        return
      }
      if (!saved) return
      const latest = this.docs.get(documentId)
      if (latest && latest.script.content.state === 'ready' && latest.script.content.text === text) {
        this.updateDoc(documentId, { script: { ...latest.script, notice: 'Saved script to file.' } })
      }
    }
  }

  async executePlanAction(documentId: string, action: QueryStoreAction, queryId: number, planId: number): Promise<boolean> {
    const doc = this.docs.get(documentId)
    if (!doc || doc.disconnected || doc.executingAction || doc.awaitingPlanRefresh) return false
    this.updateDoc(documentId, { executingAction: true })
    try {
      const req = buildQueryStorePlanAction(action, doc.connectionId, doc.database, queryId, planId)
      let response: ApiResult<ActionExecuteResult>
      try {
        response = await this.api.executeObjectAction(req)
      } catch (failure) {
        response = { ok: false, error: failure instanceof Error ? failure.message : 'Could not execute Query Store plan action.' }
      }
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
      if (action === 'queryStoreRemovePlan') this.evictPlanCacheEntry(documentId, queryId, planId)
      if (this.docs.get(documentId)?.selectedQueryId === queryId) {
        // A write can also change the previously forced plan. Keep the existing chart visible but
        // invalidate the entire query's actions until a detail request started after the write succeeds.
        this.nextGen(documentId + ':detail')
        this.cancelSlot(documentId, 'detail')
        this.updateDoc(documentId, { awaitingPlanRefresh: true, loadingDetail: false })
      }
      await this.refresh(documentId)
      return true
    } finally {
      this.updateDoc(documentId, { executingAction: false })
    }
  }

  availableWindows(documentId: string): readonly QueryStoreWindow[] {
    const doc = this.docs.get(documentId)
    return doc ? availableQueryStoreWindows(doc.view) : availableQueryStoreWindows('regressed')
  }

  availableStatistics(documentId: string): readonly QueryStoreStatistic[] {
    const doc = this.docs.get(documentId)
    return doc ? availableQueryStoreStatistics(doc.metric) : availableQueryStoreStatistics('duration')
  }

  availableMetrics(documentId: string): readonly QueryStoreMetric[] {
    const doc = this.docs.get(documentId)
    if (!doc) return availableQueryStoreMetrics(13, 3)
    if (doc.capabilities) return doc.capabilities.supportsWaitStats ? availableQueryStoreMetrics(17, 3) : availableQueryStoreMetrics(13, 3)
    if (doc.serverMajor !== undefined || doc.engineEdition !== undefined) {
      return supportsQueryStoreWaitStats(doc.serverMajor, doc.engineEdition) ? availableQueryStoreMetrics(17, 3) : availableQueryStoreMetrics(13, 3)
    }
    // Conservative default until overview confirms server version (prevents Wait Time flashing on SQL Server 2016).
    return availableQueryStoreMetrics(13, 3)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.docs.keys()]) this.cancelDocumentRequests(id)
    for (const d of this.disposables) d.dispose()
    this.docs.clear()
    this.comparisons.clear()
    this.gridStates.clear()
    this.planXmlCache.clear()
    this.compareSeqs.clear()
    this.planXmlCacheBytes = 0
    this.comparisonXmlBytes = 0
    this.inFlight.clear()
    this.slotRequests.clear()
    this.clearListeners()
  }
}
