// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot } from 'react-dom/client'
import { act, createElement } from 'react'
import {
  availableQueryStoreMetrics,
  availableQueryStoreStatistics,
  availableQueryStoreWindows,
  queryStoreLimits,
  queryStoreRegressedWindows,
  queryStoreStateLabel,
  queryStoreStatistics,
  queryStoreViews,
  queryStoreWaitStatistics,
  queryStoreWindows,
  supportsQueryStoreWaitStats
} from '../src/shared/query-store/catalog'
import {
  queryStorePlanActionRequestSchema,
  queryStoreQueryRequestSchema
} from '../src/shared/query-store/schema'
import { actionExecuteRequestSchema, actionScriptRequestSchema } from '../src/shared/actions/schema'
import { queryStoreChips } from '../src/shared/explorer/status'
import {
  buildComparisonInput,
  buildQueryStorePlanAction,
  focusQueryStorePage,
  formatQueryStoreMetricValue,
  formatQueryStoreNumericCell,
  QueryStoreService,
  type QueryStoreBackendApi,
  type QueryStoreDocumentState
} from '../src/renderer/src/query-store/QueryStoreService'
import { buildQueryStoreChartData } from '../src/renderer/src/query-store/QueryStoreChart'
import QueryStoreDocument, { buildRankedTable } from '../src/renderer/src/query-store/QueryStoreDocument'
import { queryStoreContribution } from '../src/renderer/src/contributions/query-store'
import PlanComparisonTab from '../src/renderer/src/query-store/PlanComparisonTab'
import { MountedPlans } from '../src/renderer/src/plans/mounted-plans'
import { rowName } from '../src/renderer/src/explorer/ExplorerRow'
import { sortOrder } from '../src/renderer/src/grid/local-source'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { CustomDocumentProvider } from '../src/renderer/src/services/documents'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { resolveBuiltin } from '../src/shared/theme/resolve'

const connId = '11111111-1111-4111-8111-111111111111'
const reqId = '22222222-2222-4222-8222-222222222222'

const mkDeferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('Query Store catalog & version/edition gating', () => {
  it('gates Wait Time strictly to SQL Server 2017+ / Azure SQL DB / Azure SQL MI', () => {
    expect(supportsQueryStoreWaitStats(13, 3)).toBe(false)
    expect(supportsQueryStoreWaitStats(13, 1)).toBe(false)
    expect(availableQueryStoreMetrics(13, 3)).not.toContain('waitTime')

    expect(supportsQueryStoreWaitStats(14, 3)).toBe(true)
    expect(supportsQueryStoreWaitStats(16, 3)).toBe(true)
    expect(supportsQueryStoreWaitStats(12, 5)).toBe(true)
    expect(supportsQueryStoreWaitStats(12, 8)).toBe(true)
    expect(availableQueryStoreMetrics(14, 3)).toContain('waitTime')
    expect(availableQueryStoreMetrics(12, 5)).toContain('waitTime')
    expect(availableQueryStoreMetrics(12, 8)).toContain('waitTime')
  })

  it('exposes only real DMV statistics (never fabricated percentiles)', () => {
    expect(queryStoreStatistics).toEqual(['total', 'avg', 'min', 'max', 'stdev', 'last'])
    expect(queryStoreViews).toEqual(['regressed', 'topResource', 'tracked', 'forcedPlans', 'overview'])
    expect(queryStoreWindows).toEqual(['5m', '15m', '1h', '24h', '7d', '30d'])
    expect(queryStoreLimits.maxQueries).toBe(200)
    expect(queryStoreLimits.maxIntervals).toBe(100)
    expect(queryStoreLimits.maxPlanXmlBytes).toBe(16_711_680)
  })

  it('maps Query Store actual_state codes and honest Object Explorer DB-level chips accurately', () => {
    expect(queryStoreStateLabel(0)).toBe('Off')
    expect(queryStoreStateLabel(1)).toBe('Read Only')
    expect(queryStoreStateLabel(2)).toBe('Read Write')
    expect(queryStoreStateLabel(3)).toBe('Error')
    expect(queryStoreStateLabel(undefined)).toBeUndefined()

    expect(queryStoreChips('Enabled')[0]).toMatchObject({ tone: 'success', label: 'Enabled', words: 'Query Store Enabled' })
    expect(queryStoreChips('Enabled')[0].title).toContain('live operation mode')
    expect(queryStoreChips('Read-only database')[0]).toMatchObject({ tone: 'warning', label: 'Read-only database' })
    expect(queryStoreChips('Off')[0]).toMatchObject({ tone: 'neutral', label: 'Off' })
    expect(queryStoreChips('Read Write')).toEqual([])
    expect(queryStoreChips(undefined)).toEqual([])
  })
})

describe('Query Store schemas & ActionService routing', () => {
  it('validates queryStore.query requests and rejects out-of-bounds caps or missing ids', () => {
    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', top: 200
    }).success).toBe(true)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', top: 201
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'detail'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'planXml', queryId: 42
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', statistic: 'p95'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', view: 'regressed', window: '30d'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', view: 'overview', window: '30d'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', window: '30d'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', view: 'topResource', metric: 'waitTime', statistic: 'max'
    }).success).toBe(false)

    expect(queryStoreQueryRequestSchema.safeParse({
      connectionId: connId, requestId: reqId, database: 'SalesDb', operation: 'ranked', view: 'topResource', metric: 'waitTime', statistic: 'total'
    }).success).toBe(true)
  })

  it('accepts force/unforce/remove plan requests in BOTH ActionService script and execute schemas', () => {
    for (const action of ['queryStoreForcePlan', 'queryStoreUnforcePlan', 'queryStoreRemovePlan'] as const) {
      const req = {
        action,
        connectionId: connId,
        requestId: reqId,
        target: { kind: 'database' as const, name: 'SalesDb' },
        queryId: 42,
        planId: 107
      }
      expect(queryStorePlanActionRequestSchema.safeParse(req).success, action).toBe(true)
      expect(actionScriptRequestSchema.safeParse(req).success, `${action} script`).toBe(true)
      expect(actionExecuteRequestSchema.safeParse(req).success, `${action} execute`).toBe(true)
    }
    expect(actionExecuteRequestSchema.safeParse({
      action: 'queryStoreForcePlan',
      connectionId: connId,
      requestId: reqId,
      target: { kind: 'server' },
      queryId: 42,
      planId: 107
    }).success).toBe(false)
  })
})

describe('QueryStoreService, ChartView ring builder, and Plan Comparison', () => {
  function createHarness(apiOverrides: Partial<QueryStoreBackendApi> = {}) {
    let nextId = 1
    const opened: { id: string; kind: string; name: string }[] = []
    const queriesOpened: { sql: string; title: string }[] = []
    const notices: { severity: string; message: string }[] = []
    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn(async req => {
        if (req.operation === 'overview') {
          return {
            ok: true as const,
            value: {
              operation: 'overview' as const,
              database: req.database,
              elapsedMs: 12,
              options: {
                actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
                readonlyReason: 0, currentStorageSizeMb: 48, maxStorageSizeMb: 1000, flushIntervalSeconds: 900,
                intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
                queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO', waitStatsCaptureModeDesc: 'ON'
              },
              capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
              summary: { totalQueries: 420, totalPlans: 612, forcedPlans: 3, failedForcedPlans: 0 }
            }
          }
        }
        if (req.operation === 'ranked') {
          return {
            ok: true as const,
            value: {
              operation: 'ranked' as const,
              database: req.database,
              elapsedMs: 18,
              rows: [
                {
                  queryId: 42, objectId: 100, objectName: 'dbo.GetOrders', sqlPreview: 'SELECT * FROM dbo.Orders WHERE CustomerId = @p0',
                  executions: 1850, metricValue: 245.5, recentMetricValue: 245.5, historyMetricValue: 41.2, regressionDelta: 204.3,
                  planCount: 2, hasForcedPlan: true, hasForceFailure: false, lastExecutionTime: '2026-12-13T18:00:00Z'
                }
              ]
            }
          }
        }
        if (req.operation === 'detail') {
          return {
            ok: true as const,
            value: {
              operation: 'detail' as const,
              database: req.database,
              elapsedMs: 15,
              detail: {
                queryId: 42, objectId: 100, objectName: 'dbo.GetOrders',
                sqlText: 'SELECT * FROM dbo.Orders WHERE CustomerId = @p0',
                plans: [
                  {
                    planId: 107, queryId: 42, isForcedPlan: true, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false,
                    compatibilityLevel: 160, engineVersion: '16.0.4150.1', countCompiles: 4, executions: 1200, metricValue: 41.2,
                    avgDurationMs: 41.2, avgCpuMs: 18.4, avgLogicalReads: 420, avgWaitTimeMs: 6.1
                  },
                  {
                    planId: 112, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: true,
                    compatibilityLevel: 160, engineVersion: '16.0.4150.1', countCompiles: 2, executions: 650, metricValue: 245.5,
                    avgDurationMs: 245.5, avgCpuMs: 110.2, avgLogicalReads: 9820, avgWaitTimeMs: 42.3
                  }
                ],
                intervals: [
                  { intervalId: 1, startTime: '2026-12-13T16:00:00Z', endTime: '2026-12-13T17:00:00Z', planId: 107, executions: 600, metricValue: 40.1, avgDurationMs: 40.1, avgCpuMs: 17.0, avgLogicalReads: 410 },
                  { intervalId: 2, startTime: '2026-12-13T17:00:00Z', endTime: '2026-12-13T18:00:00Z', planId: 112, executions: 650, metricValue: 245.5, avgDurationMs: 245.5, avgCpuMs: 110.2, avgLogicalReads: 9820 }
                ]
              }
            }
          }
        }
        return {
          ok: true as const,
          value: {
            operation: 'planXml' as const,
            database: req.database,
            elapsedMs: 8,
            plan: { queryId: req.queryId!, planId: req.planId!, planXml: '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"/>', xmlBytes: 75 }
          }
        }
      }),
      scriptObjectAction: vi.fn(async req => ({
        ok: true as const,
        value: { text: `EXEC sys.sp_query_store_force_plan @query_id = ${(req as { queryId: number }).queryId}, @plan_id = ${(req as { planId: number }).planId};\n`, database: 'SalesDb', warnings: [] }
      })),
      executeObjectAction: vi.fn(async () => ({
        ok: true as const,
        value: { steps: [{ status: 'done' as const, title: 'Force plan 107 for query 42' }], messages: [], elapsedMs: 9 }
      })),
      ...apiOverrides
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: (kind, name) => { const id = `doc-${nextId++}`; opened.push({ id, kind, name }); return { id } as never },
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: (sql, title) => { queriesOpened.push({ sql: sql ?? '', title: title ?? '' }); return { id: 'q' } as never },
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver' } as never] },
      notifications: { notify: (n: { severity: string; message: string }) => { notices.push({ severity: n.severity, message: n.message }); return 1 } },
      api
    })
    return { service, api, opened, queriesOpened, notices }
  }

  it('keeps script exports bound to the current query, plan and forced state, including late replies', async () => {
    const stale = mkDeferred<{ ok: true; value: { text: string; database: string; warnings: [] } }>()
    const { service, api, queriesOpened } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'regressed')
    const script = () => service.getSnapshot().documents[docId].script
    await vi.waitFor(() => expect(service.getSnapshot().documents[docId]?.selectedPlanId).toBe(107))
    service.resizeScriptDrawer(docId, 0.4)
    service.toggleScriptDrawer(docId)
    await vi.waitFor(() => expect(script()).toMatchObject({ action: 'queryStoreUnforcePlan', planId: 107, content: { state: 'ready' } }))
    await service.deliverActionScript(docId, 'newQuery')
    expect(script().notice).toBeDefined()

    vi.mocked(api.scriptObjectAction).mockReturnValueOnce(stale.promise)
    service.selectPlan(docId, 112)
    expect(script()).toMatchObject({ action: 'queryStoreForcePlan', planId: 112, size: 0.4, content: { state: 'loading' } })
    expect(script().notice).toBeUndefined()
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(1)
    service.toggleScriptDrawer(docId)
    service.selectPlan(docId, 107)
    stale.resolve({ ok: true, value: { text: 'stale', database: 'SalesDb', warnings: [] } })
    await stale.promise
    expect(script()).toMatchObject({ open: false, content: { state: 'idle' } })
    service.toggleScriptDrawer(docId)
    await vi.waitFor(() => expect(script()).toMatchObject({ action: 'queryStoreUnforcePlan', planId: 107, content: { state: 'ready' } }))

    const detail = service.getSnapshot().documents[docId].detail!
    vi.mocked(api.queryStoreQuery).mockResolvedValueOnce({ ok: true, value: {
      operation: 'detail', database: 'SalesDb', elapsedMs: 1, detail: { ...detail, plans: detail.plans.map(p => ({ ...p, isForcedPlan: false })) }
    } })
    await service.loadDetail(docId, 42)
    expect(script()).toMatchObject({ action: 'queryStoreForcePlan', planId: 107, content: { state: 'ready' } })
    vi.mocked(api.scriptObjectAction).mockResolvedValueOnce({ ok: true, value: { text: 'wrong database', database: 'OtherDb', warnings: [] } })
    await service.previewActionScript(docId, 'queryStoreForcePlan', 42, 107)
    expect(script().content.state).toBe('failed')
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(1)
    await service.previewActionScript(docId, 'queryStoreForcePlan', 42, 107)
    service.selectQuery(docId, 43)
    expect(script().content).toMatchObject({ state: 'idle', message: 'Select a query and plan to preview its T-SQL here, or use Script to reopen this drawer.' })
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(1)
    service.dispose()
  })

  it('keeps pre-write scripts unavailable through a pending or failed refresh, then restores the fresh action', async () => {
    const pending = mkDeferred<Awaited<ReturnType<QueryStoreBackendApi['queryStoreQuery']>>>()
    const { service, api, queriesOpened } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'regressed')
    const doc = () => service.getSnapshot().documents[docId]
    await vi.waitFor(() => expect(doc().planXml).toBeTruthy())
    const detail = doc().detail!
    const query = vi.mocked(api.queryStoreQuery)
    const respond = query.getMockImplementation()!
    query.mockImplementation(req => req.operation === 'detail' ? pending.promise : respond(req))

    service.toggleScriptDrawer(docId)
    await vi.waitFor(() => expect(doc().script.action).toBe('queryStoreUnforcePlan'))
    await service.executePlanAction(docId, 'queryStoreUnforcePlan', 42, 107)
    expect(doc().loadingDetail).toBe(true)
    service.toggleScriptDrawer(docId)
    service.toggleScriptDrawer(docId)
    await service.previewActionScript(docId, 'queryStoreUnforcePlan', 42, 107)
    expect(doc().script.content.state).toBe('idle')
    expect(api.scriptObjectAction).toHaveBeenCalledOnce()

    pending.resolve({ ok: false, error: 'Refresh failed' })
    await vi.waitFor(() => expect(doc().detailError?.message).toBe('Refresh failed'))
    const retry = mkDeferred<Awaited<ReturnType<QueryStoreBackendApi['queryStoreQuery']>>>()
    query.mockReturnValueOnce(retry.promise)
    const refreshing = service.loadDetail(docId, 42)
    service.selectPlan(docId, 112)
    service.selectPlan(docId, 107)
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(0)
    expect(api.scriptObjectAction).toHaveBeenCalledOnce()

    retry.resolve({ ok: true, value: {
      operation: 'detail', database: 'SalesDb', elapsedMs: 1, detail: { ...detail, plans: detail.plans.map(p => ({ ...p, isForcedPlan: false })) }
    } })
    await refreshing
    expect(doc().script).toMatchObject({ open: true, action: 'queryStoreForcePlan', planId: 107, content: { state: 'ready' } })
    service.dispose()
  })

  it('rejects a late pre-removal detail and blocks exports after a failed refresh until the removed plan is gone', async () => {
    const late = mkDeferred<Awaited<ReturnType<QueryStoreBackendApi['queryStoreQuery']>>>()
    const pending = mkDeferred<Awaited<ReturnType<QueryStoreBackendApi['queryStoreQuery']>>>()
    const { service, api, queriesOpened } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'regressed')
    const doc = () => service.getSnapshot().documents[docId]
    await vi.waitFor(() => expect(doc().planXml).toBeTruthy())
    const detail = doc().detail!
    const query = vi.mocked(api.queryStoreQuery)
    await service.previewActionScript(docId, 'queryStoreRemovePlan', 42, 107)
    query.mockReturnValueOnce(late.promise).mockReturnValueOnce(pending.promise)
    const previousLoad = service.loadDetail(docId, 42)
    const removal = service.executePlanAction(docId, 'queryStoreRemovePlan', 42, 107)
    await vi.waitFor(() => expect(doc().loadingOverview).toBe(true))
    late.resolve({ ok: true, value: { operation: 'detail', database: 'SalesDb', elapsedMs: 1, detail } })
    await previousLoad
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(0)
    expect(doc().script.content.state).toBe('idle')
    pending.resolve({ ok: false, error: 'Refresh failed' })
    await removal
    expect(doc().overviewError?.message).toBe('Refresh failed')
    service.toggleScriptDrawer(docId)
    service.toggleScriptDrawer(docId)
    await service.previewActionScript(docId, 'queryStoreRemovePlan', 42, 107)
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(0)
    expect(api.scriptObjectAction).toHaveBeenCalledOnce()
    expect(await service.executePlanAction(docId, 'queryStoreRemovePlan', 42, 107)).toBe(false)
    expect(api.executeObjectAction).toHaveBeenCalledOnce()

    const respond = query.getMockImplementation()!
    query.mockImplementation(req => req.operation === 'detail' ? Promise.resolve({ ok: true, value: {
      operation: 'detail', database: 'SalesDb', elapsedMs: 1, detail: { ...detail, plans: detail.plans.filter(p => p.planId !== 107) }
    } }) : respond(req))
    await service.refresh(docId)
    await vi.waitFor(() => expect(doc().script).toMatchObject({ open: true, action: 'queryStoreForcePlan', planId: 112, content: { state: 'ready' } }))
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened[0].sql).toContain('@plan_id = 112;')
    service.dispose()
  })

  it('retires the refresh notice when unforcing the last matching query leaves the ranked list empty', async () => {
    const { service, api, queriesOpened } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'forcedPlans')
    const doc = () => service.getSnapshot().documents[docId]
    await vi.waitFor(() => expect(doc().planXml).toBeTruthy())
    service.toggleScriptDrawer(docId)
    await vi.waitFor(() => expect(doc().script.content.state).toBe('ready'))
    const query = vi.mocked(api.queryStoreQuery)
    const respond = query.getMockImplementation()!
    query.mockImplementation(req => req.operation === 'ranked' ? Promise.resolve({ ok: true, value: {
      operation: 'ranked', database: 'SalesDb', elapsedMs: 1, rows: []
    } }) : respond(req))
    expect(await service.executePlanAction(docId, 'queryStoreUnforcePlan', 42, 107)).toBe(true)
    expect(doc().selectedQueryId).toBeUndefined()
    expect(doc().awaitingPlanRefresh).toBeFalsy()
    expect(doc().script).toMatchObject({ open: true, content: { state: 'idle', message: expect.stringContaining('Select a query') } })
    await service.refresh(docId)
    await service.deliverActionScript(docId, 'newQuery')
    expect(queriesOpened).toHaveLength(0)
    expect(api.scriptObjectAction).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('retains the stale plan guard on a failed ranked refresh until a tracked search succeeds with no matches', async () => {
    const { service, api } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'tracked')
    const doc = () => service.getSnapshot().documents[docId]
    await vi.waitFor(() => expect(doc().planXml).toBeTruthy())
    service.toggleScriptDrawer(docId)
    const query = vi.mocked(api.queryStoreQuery)
    const respond = query.getMockImplementation()!
    query.mockImplementation(req => req.operation === 'ranked' ? Promise.resolve({ ok: false, error: 'Refresh failed' }) : respond(req))
    await service.executePlanAction(docId, 'queryStoreUnforcePlan', 42, 107)
    expect(doc()).toMatchObject({ awaitingPlanRefresh: true, selectedPlanId: 107, rankedError: { message: 'Refresh failed' } })
    await service.previewActionScript(docId, 'queryStoreUnforcePlan', 42, 107)
    expect(api.scriptObjectAction).toHaveBeenCalledOnce()
    query.mockResolvedValueOnce({ ok: true, value: { operation: 'ranked', database: 'SalesDb', elapsedMs: 1, rows: [] } })
    service.setSearchText(docId, 'no matches')
    service.submitTrackedSearch(docId)
    await vi.waitFor(() => expect(doc().selectedQueryId).toBeUndefined())
    expect(doc().awaitingPlanRefresh).toBeFalsy()
    expect(doc().script).toMatchObject({ open: true, content: { state: 'idle', message: expect.stringContaining('Select a query') } })
    service.dispose()
  })

  it('loads overview, ranked, detail, scripts via ActionService, executes via ActionService, and opens native Plan Comparison', async () => {
    const { service, api, opened, queriesOpened, notices } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'regressed')
    await vi.waitFor(() => {
      const snap = service.getSnapshot().documents[docId]
      expect(snap?.detail?.plans.length).toBe(2)
      expect(snap?.planXml).toContain('ShowPlanXML')
    })

    // Preview script via ActionService
    service.selectPlan(docId, 112)
    await service.previewActionScript(docId, 'queryStoreForcePlan', 42, 112)
    expect(api.scriptObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      action: 'queryStoreForcePlan',
      target: { kind: 'database', name: 'SalesDb' },
      queryId: 42,
      planId: 112
    }))
    expect(service.getSnapshot().documents[docId].script.content).toMatchObject({ state: 'ready' })

    // Execute via ActionService
    const ok = await service.executePlanAction(docId, 'queryStoreForcePlan', 42, 112)
    expect(ok).toBe(true)
    expect(api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      action: 'queryStoreForcePlan',
      target: { kind: 'database', name: 'SalesDb' },
      queryId: 42,
      planId: 112
    }))
    expect(notices.some(n => n.message.includes('Forced plan #112'))).toBe(true)

    // 1-click Compare Plans… opens native planComparison tab with 2 frozen ComparisonInputs
    const cmpId = await service.comparePlans(docId, 107, 112)
    expect(cmpId).toBeDefined()
    expect(opened.some(d => d.kind === 'planComparison')).toBe(true)
    const cmpState = service.getSnapshot().comparisons[cmpId!]
    expect(cmpState.inputs).toHaveLength(2)
    expect(cmpState.inputs[0].label).toContain('Plan #107 (Forced)')
    expect(cmpState.inputs[1].label).toContain('Plan #112')

    // Open SQL in query tab
    service.openSqlInQueryTab(docId)
    expect(queriesOpened[0].sql).toContain('SELECT * FROM dbo.Orders')

    service.dispose()
  })

  it('shows real interval bounds, never plotting the scheduled end of a running interval', () => {
    const plan = { planId: 7, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 2, executions: 500, metricValue: 40, avgDurationMs: 40, avgCpuMs: 12, avgLogicalReads: 300 }
    const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute)
    const point = (day: number, hour: number, duration: number) => ({ intervalId: day, planId: 7,
      startTime: at(day, hour).toISOString(), endTime: at(day, hour + duration).toISOString(),
      executions: 500, metricValue: 40, avgDurationMs: 40, avgCpuMs: 12, avgLogicalReads: 300 })
    const now = at(31, 0, 55)
    const daily = point(30, 18, 24)
    const active = buildQueryStoreChartData([plan], [daily], 'duration', now.toISOString())
    expect(active.ring?.time(0)).toBe(+at(30, 18))
    expect(active.endTime).toBe(+now)
    expect(active.ring?.lastTime).toBe(+now)
    expect(active.spanMs).toBe(+now - +at(30, 18))
    expect(active.formatSample?.(+now)).toBe('Dec 30 18:00–Dec 31 18:00')
    const hour = buildQueryStoreChartData([plan], [point(30, 9, 1)], 'duration', now.toISOString())
    expect(hour.ring?.time(0)).toBe(+at(30, 9))
    expect(hour.ring?.lastTime).toBe(+at(30, 10))
    expect(hour.spanMs).toBe(3_600_000)
    expect(hour.formatSample?.(+at(30, 9))).toBe('Dec 30 09:00–10:00')
    const history = buildQueryStoreChartData([plan], [daily, point(29, 18, 24)], 'duration', now.toISOString())
    expect(history.ring?.time(0)).toBe(+at(29, 18))
    expect(history.ring?.lastTime).toBe(+at(30, 18))
    expect(history.formatAxis?.(+at(29, 18))).toBe('Dec 29 18:00')
    expect(history.formatAxis?.(+at(30, 18))).toBe('Dec 30 18:00')
    const week = buildQueryStoreChartData([plan], [point(30, 9, 1)], 'duration', now.toISOString(), true)
    expect(week.formatAxis?.(+at(30, 10))).toBe('Dec 30 10:00')
    const future = buildQueryStoreChartData([plan], [point(31, 1, 1)], 'duration', now.toISOString())
    expect(future.ring).toBeUndefined()
    const boundary = buildQueryStoreChartData([plan], [point(31, 0, 1)], 'duration', at(31, 0).toISOString())
    expect(boundary.ring?.length).toBe(1)
    expect(boundary.endTime).toBe(+at(31, 0))
    // Make the offset change deterministic even on CI machines that run in UTC.
    const cutover = +at(30, 10)
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (this: Date) { return +this < cutover ? 300 : 360 })
    try {
      const repeated = buildQueryStoreChartData([plan], [point(30, 9, 1)], 'duration', now.toISOString())
      expect(repeated.formatSample?.(+at(30, 9))).toBe('Dec 30 09:00 UTC-5–10:00 UTC-6')
      expect(repeated.formatAxis?.(cutover)).toBe('Dec 30 10:00 UTC-6')
    } finally { offset.mockRestore() }
  })

  it('builds ChartView MetricRing series marking forced plans clearly', () => {
    const data = buildQueryStoreChartData(
      [
        { planId: 107, queryId: 42, isForcedPlan: true, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 2, executions: 500, metricValue: 40, avgDurationMs: 40, avgCpuMs: 12, avgLogicalReads: 300 },
        { planId: 112, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: true, compatibilityLevel: 160, countCompiles: 1, executions: 200, metricValue: 240, avgDurationMs: 240, avgCpuMs: 90, avgLogicalReads: 4000 }
      ],
      [
        { intervalId: 1, startTime: '2026-12-13T16:00:00Z', endTime: '2026-12-13T17:00:00Z', planId: 107, executions: 500, metricValue: 40, avgDurationMs: 40, avgCpuMs: 12, avgLogicalReads: 300 },
        { intervalId: 2, startTime: '2026-12-13T17:00:00Z', endTime: '2026-12-13T18:00:00Z', planId: 112, executions: 200, metricValue: 240, avgDurationMs: 240, avgCpuMs: 90, avgLogicalReads: 4000 }
      ],
      'duration', '2026-12-13T17:58:00Z'
    )
    expect(data.ring).toBeDefined()
    expect(data.ring!.length).toBe(2)
    expect(data.series.map(s => s.label)).toEqual(['Plan #107 (Forced)', 'Plan #112'])
    expect(data.unit).toBe('ms')
    expect(formatQueryStoreMetricValue('duration', 1500)).toContain('s')
    expect(formatQueryStoreMetricValue('memory', 2048)).toContain('MB')
    expect(buildQueryStorePlanAction('queryStoreRemovePlan', connId, 'SalesDb', 42, 107).target).toEqual({ kind: 'database', name: 'SalesDb' })
    expect(buildComparisonInput('SalesDb', 'SQL01', 42, {
      planId: 107, queryId: 42, isForcedPlan: true, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 2, executions: 500, metricValue: 40, avgDurationMs: 40, avgCpuMs: 12, avgLogicalReads: 300
    }, '<ShowPlanXML/>').provenance).toContain('SalesDb')
  })

  it.each([
    ['refused', { overviewError: { code: 'PERMISSION_DENIED', message: 'denied', retryable: true } }, 'denied'],
    ['off', { options: { actualState: 0, actualStateDesc: 'OFF', desiredState: 0, desiredStateDesc: 'OFF', readonlyReason: 0, currentStorageSizeMb: 0, maxStorageSizeMb: 100, flushIntervalSeconds: 900, intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200, queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO' } }, 'Query Store is Off']
  ] as const)('keeps the focus in the page when its first read ends without a list (%s)', async (_what, end, said) => {
    const { service } = createHarness(), documentId = 'qs-first-read'
    const seed = {
      documentId, connectionId: connId, serverLabel: 'sql01', database: 'SalesDb', view: 'regressed' as const, window: '1h' as const, metric: 'duration' as const, statistic: 'avg' as const, searchText: '',
      loadingOverview: true, loadingRanked: true, loadingDetail: false, loadingPlanXml: false, executingAction: false, rows: [], rowsTruncated: false,
      script: { open: false, size: 0.28, content: { state: 'idle' as const, message: '' } }
    }
    service.seedDocument(seed)
    const fakeWorkbench = {
      queryStore: service, documents: { newQuery: vi.fn(), focusActive: vi.fn() }, commands: { execute: vi.fn() }, platform: 'win32', settings: new SnapshotStore({ values: {} }),
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: resolveBuiltin('dark'), fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 })
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId }) })) })
    focusQueryStorePage(documentId)
    expect(document.activeElement?.getAttribute('role')).toBe('grid')
    await act(async () => { service.seedDocument({ ...seed, loadingOverview: false, loadingRanked: false, ...end }) })
    expect(host.textContent).toContain(said)
    expect(host.querySelector('[role="grid"]')).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Query Store View')
    await act(async () => { root.unmount() })
    host.remove()
  })

  it('says that the queries are on their way through both reads of a refresh, and that there are none only once they are read', async () => {
    const { service } = createHarness(), documentId = 'qs-reading'
    const seed = {
      documentId, connectionId: connId, serverLabel: 'sql01', database: 'SalesDb', view: 'regressed' as const, window: '1h' as const, metric: 'duration' as const, statistic: 'avg' as const, searchText: '',
      loadingOverview: true, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false, rows: [], rowsTruncated: false,
      script: { open: false, size: 0.28, content: { state: 'idle' as const, message: '' } }
    }
    service.seedDocument(seed)
    const fakeWorkbench = {
      queryStore: service, documents: { newQuery: vi.fn(), focusActive: vi.fn() }, commands: { execute: vi.fn() }, platform: 'win32', settings: new SnapshotStore({ values: {} }),
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: resolveBuiltin('dark'), fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 })
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId }) })) })
    const none = /No matching queries|No query selected|0 queries|No force failures|No Query Store options/
    for (const busy of [{}, { loadingOverview: false, loadingRanked: true }]) {
      await act(async () => { service.seedDocument({ ...seed, ...busy }) })
      expect(host.textContent).toContain('Loading queries…')
      expect(host.textContent).not.toMatch(none)
    }
    await act(async () => { service.seedDocument({ ...seed, loadingOverview: false }) })
    expect(host.textContent).toContain('No query selected')
    expect(host.textContent).not.toContain('Loading')
    await act(async () => { service.seedDocument({ ...seed, view: 'overview' }) })
    expect(host.textContent).not.toMatch(none)
    // The overview read before stays through a refresh, so it says that another is on its way.
    const options = { actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE', readonlyReason: 0, currentStorageSizeMb: 64, maxStorageSizeMb: 1000, flushIntervalSeconds: 900, intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200, queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO' }
    const shown = () => host.querySelector('.qs-overview')!.textContent!
    for (const busy of [true, false]) {
      await act(async () => { service.seedDocument({ ...seed, view: 'overview', options, loadingOverview: busy }) })
      expect(shown()).toContain('64 MB')
      expect(shown().includes('Loading')).toBe(busy)
      // The word stands beside the buttons, not among the views they open.
      expect(host.querySelectorAll('.qs-overview-jumps')).toHaveLength(1)
      expect(host.querySelector('.qs-overview-jumps')!.textContent).not.toContain('Loading')
    }
    await act(async () => { root.unmount() })
    host.remove()
  })

  it('renders QueryStoreDocument cleanly with controls, overview, and SQL 2016 waitTime hidden', async () => {
    const { service } = createHarness()
    const docId = 'qs-render-1'
    service.seedDocument({
      documentId: docId,
      connectionId: connId,
      serverLabel: 'SQL2016',
      database: 'LegacyDb',
      view: 'overview',
      window: '1h',
      metric: 'duration',
      statistic: 'avg',
      searchText: '',
      loadingOverview: false,
      loadingRanked: false,
      loadingDetail: false,
      loadingPlanXml: false,
      executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 32, maxStorageSizeMb: 512, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: false, canRead: true, canWrite: true },
      summary: { totalQueries: 88, totalPlans: 120, forcedPlans: 1, failedForcedPlans: 0 },
      rows: [],
      rowsTruncated: false,
      script: { open: false, size: 0.28, content: { state: 'idle', message: 'Select an action.' } }
    })

    const activeTheme = resolveBuiltin('dark')
    const themeStore = new SnapshotStore({
      revision: 1,
      preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' },
      active: activeTheme,
      fallback: false,
      themes: [],
      problems: [],
      problemsOmitted: 0,
      noticeId: 0
    })
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: themeStore,
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })

    // The page can change the server's plans, so the server is in its text, not only in a tooltip.
    const heading = host.querySelector('.qs-toolbar .document-header')!
    expect(heading.querySelector('h1')?.textContent).toBe('Query Store')
    expect([...heading.querySelectorAll('nav[aria-label="Location"] li')].map(step => [step.textContent, step.getAttribute('title')]))
      .toEqual([['SQL2016', 'SQL2016'], ['LegacyDb', 'LegacyDb']])
    // The filters scroll in a narrow pane; the state and Refresh stay beside them.
    const scrolling = host.querySelector('.qs-toolbar .scroll-strip-viewport')!, pinned = host.querySelector('.qs-toolbar .scroll-strip-end')!
    expect(scrolling.contains(heading)).toBe(true)
    expect(scrolling.querySelector('select')?.getAttribute('aria-label')).toBe('Query Store View')
    expect([...pinned.querySelectorAll('button')].map(button => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Query Store status: Read Write', 'Refresh'])
    expect(scrolling.contains(pinned)).toBe(false)
    expect(host.textContent).toContain('Read Write')
    expect(host.textContent).toContain('32 MB')
    expect(service.availableMetrics(docId)).not.toContain('waitTime')

    // Script opens the drawer and closes it again, and looks pressed in between.
    const overview = service.getSnapshot().documents[docId]
    const plan = (planId: number) => ({ planId, queryId: 42, isForcedPlan: false, forceFailureCount: 0, executions: 1, metricValue: 1, avgDurationMs: 1 })
    await act(async () => { service.seedDocument({ ...overview, view: 'regressed', selectedQueryId: 42, selectedPlanId: 107, detail: { queryId: 42, sqlText: 'SELECT 1', plans: [plan(107)], intervals: [] } as never }) })
    const script = () => [...host.querySelectorAll<HTMLButtonElement>('.qs-plan-bar .qs-btn')].find(button => button.textContent === 'Script')!
    const drawer = () => service.getSnapshot().documents[docId].script.open
    for (const open of [true, false, true, false]) {
      await act(async () => { script().click() })
      expect([drawer(), script().getAttribute('aria-pressed')]).toEqual([open, String(open)])
    }
    // What stops a new script never stops closing the drawer.
    for (const busy of [{ executingAction: true }, { awaitingPlanRefresh: true }]) {
      const page = service.getSnapshot().documents[docId]
      await act(async () => { service.seedDocument({ ...page, ...busy, script: { ...page.script, open: true } }) })
      expect(script().disabled, Object.keys(busy)[0]).toBe(false)
      await act(async () => { script().click() })
      expect([drawer(), script().disabled], Object.keys(busy)[0]).toEqual([false, true])
      await act(async () => { service.seedDocument(page) })
    }

    // Another query keeps the timeline and the actions of the one before, out of reach, until its own arrive.
    const plans = (...ids: number[]) => ids.map(id => ({ ...plan(id), isForcedPlan: id === 107 }))
    const first = { ...overview, view: 'regressed', selectedQueryId: 42, selectedPlanId: 107, comparePlanId: 112, detail: { queryId: 42, sqlText: 'SELECT 1', plans: plans(107, 112), intervals: [] } } as never as QueryStoreDocumentState
    const chart = () => host.querySelector<HTMLElement>('.qs-chart-panel')!, legend = () => chart().querySelectorAll('.qs-plan-legend-pill').length
    const summary = () => host.querySelector<HTMLElement>('.qs-plan-bar-left')!
    const controls = () => [...host.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('.qs-plan-bar .qs-plan-bar-actions > button, .qs-plan-bar .qs-plan-bar-actions select')]
    const names = () => controls().map(control => control.getAttribute('aria-label') ?? control.textContent)
    const all = ['Plan to Compare Against', 'Compare Plans…', 'Open SQL', 'Unforce Plan', 'Remove Plan', 'Script'], noStatistics = 'No interval statistics recorded'
    await act(async () => { service.seedDocument(first) })
    expect([names(), controls().filter(control => control.disabled), legend(), chart().inert, summary().inert]).toEqual([all, [], 2, false, false])
    expect(chart().textContent).toContain(noStatistics)
    const next = { ...first, selectedQueryId: 108, selectedPlanId: undefined, comparePlanId: undefined, detail: undefined, loadingDetail: true }
    await act(async () => { service.seedDocument(next) })
    expect([names(), controls().filter(control => !control.disabled), legend(), chart().inert, summary().inert]).toEqual([all, [], 2, true, true])
    expect(summary().textContent).toContain('Query #42 · Plan #107')
    expect(chart().textContent).not.toContain(noStatistics)
    expect(chart().textContent).toContain('Loading the plan timeline…')
    // An open drawer can still be closed.
    await act(async () => { service.seedDocument({ ...next, script: { ...next.script, open: true } }) })
    expect(script().disabled).toBe(false)
    await act(async () => { service.seedDocument({ ...first, selectedQueryId: 108, selectedPlanId: 201, comparePlanId: undefined, detail: { queryId: 108, sqlText: 'SELECT 2', plans: plans(201), intervals: [] } as never }) })
    expect([legend(), chart().inert, summary().inert, summary().textContent]).toEqual([1, false, false, expect.stringContaining('Query #108 · Plan #201')])
    // A failure lets go of them: a retry has nothing old to show.
    await act(async () => { service.seedDocument({ ...next, loadingDetail: false, detailError: { code: 'SQL_ERROR', message: 'It failed.', retryable: true } }) })
    await act(async () => { service.seedDocument(next) })
    expect([legend(), summary().textContent]).toEqual([0, 'Query #108'])

    // Without a plan, the page says one is loading only while one may still come.
    const planless = { ...overview, view: 'regressed', selectedQueryId: 42, selectedPlanId: undefined, planXml: undefined, detail: { queryId: 42, sqlText: 'SELECT 1', plans: [], intervals: [] } } as never as QueryStoreDocumentState
    const loading = 'Loading execution plan…', none = 'No plan XML available'
    for (const [name, change, title] of [
      ['no plans', {}, none],
      ['detail on its way', { loadingDetail: true }, loading],
      ['no detail yet', { detail: undefined }, loading],
      ['plan on its way', { loadingPlanXml: true }, loading],
      ['plan chosen, not asked for yet', { selectedPlanId: 107 }, loading]
    ] as [string, Partial<QueryStoreDocumentState>, string][]) {
      await act(async () => { service.seedDocument({ ...planless, ...change }) })
      const text = host.querySelector('.qs-plan-viewer-wrap')?.textContent
      expect([loading, none].filter(words => text?.includes(words)), name).toEqual([title])
    }

    // A refresh that failed before the query's plans were read leaves nothing on its way, and nothing of another query's.
    const failed = { code: 'SQL_ERROR', message: 'Refresh failed', retryable: true } as const
    const said = () => [chart().textContent, host.querySelector('.qs-plan-viewer-wrap')?.textContent, ...controls().map(control => control.title)].join('\n')
    const unread = 'Execution plan not loaded', rows = [{ queryId: 108, planCount: 1, executions: 1 }] as never as QueryStoreDocumentState['rows']
    const stranded = { ...next, rows, loadingDetail: false }
    for (const error of [{ overviewError: failed }, { rankedError: failed }]) {
      await act(async () => { service.seedDocument({ ...first, rows }) })
      await act(async () => { service.seedDocument({ ...stranded, ...error }) })
      expect(said(), Object.keys(error)[0]).not.toMatch(/Loading|No plan XML|No interval statistics/)
      expect(said()).toContain('The plan timeline was not loaded.')
      expect(said()).toContain('This query\'s plans were not loaded.')
      expect(said()).toContain(unread)
      expect([legend(), summary().textContent, controls().filter(control => !control.disabled)]).toEqual([0, 'Query #108', []])
      // The next try says it is loading again.
      for (const busy of [{ loadingOverview: true }, { loadingRanked: true }, { loadingDetail: true }]) {
        await act(async () => { service.seedDocument({ ...stranded, ...error, ...busy }) })
        expect(said(), Object.keys(busy)[0]).toContain('Loading the plan timeline…')
        expect(said()).toContain(loading)
        expect(said()).not.toContain('not loaded')
      }
    }
    // So does one that failed before the chosen plan was read, while the query's timeline stays.
    await act(async () => { service.seedDocument({ ...first, rows, planXml: undefined, overviewError: failed }) })
    expect([legend(), chart().inert, said().includes(unread), said().includes(loading)]).toEqual([2, false, true, false])
    await act(async () => { service.seedDocument({ ...first, rows, planXml: undefined, overviewError: failed, loadingPlanXml: true }) })
    expect([said().includes(unread), said().includes(loading)]).toEqual([false, true])
    // What was read is not called unread: a query without plans, and a plan stored without its XML.
    await act(async () => { service.seedDocument({ ...planless, rows, overviewError: failed }) })
    expect([said().includes('not loaded'), said().includes(none)]).toEqual([false, true])
    await act(async () => { service.seedDocument({ ...first, rows, planXml: '', planXmlQueryId: 42, planXmlPlanId: 107, overviewError: failed }) })
    expect([legend(), said().includes('not loaded'), said().includes(none)]).toEqual([2, false, true])

    // In a narrow pane the scroll arrows come after the controls, so the View stays where it is. A disconnected page, with no queries to show, still gives
    // the focus to its View.
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(900)
    await act(async () => { root.render(null) })
    service.seedDocument({ ...overview, view: 'regressed', disconnected: true })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    expect(host.querySelector('[role="grid"]')).toBeNull()
    expect(host.querySelector('[aria-label="Scroll Query Store controls left"]')).not.toBeNull()
    expect(host.querySelector('select, button')?.getAttribute('aria-label')).toBe('Query Store View')
    focusQueryStorePage(docId)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Query Store View')
    width.mockRestore()
    const status = host.querySelector<HTMLButtonElement>('[aria-label="Query Store status: Disconnected"]')!
    expect(status.title).toBe('Disconnected')
    await act(async () => { status.click() })
    const details = document.querySelector('[aria-label="Query Store status details"]')!
    expect(details.textContent).toContain('Mode: Disconnected')
    expect(details.textContent).not.toMatch(/READ_WRITE|Storage:/)

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })
})

describe('Query Store Round 1 adversarial regressions (H4, H5, H6, M2, M5, M6, L1, L3)', () => {
  it('H4: cancels superseded slot requests, chunks >16 cancellations, and disconnects cleanly on connection loss', async () => {
    const cancelledBatches: (readonly string[])[] = []
    let closeCb: ((id: string) => void) | undefined
    class TestConnStore<T> extends SnapshotStore<T> {
      set(next: T): void { this.publish(next) }
    }
    const connStore = new TestConnStore([{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1' } as never])
    const pendingRanked: { id: string; d: ReturnType<typeof mkDeferred<never>> }[] = []

    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn((req): ReturnType<QueryStoreBackendApi['queryStoreQuery']> => {
        if (req.operation === 'ranked') {
          const d = mkDeferred<never>()
          pendingRanked.push({ id: req.requestId, d })
          return d.promise
        }
        if (req.operation === 'planXml') {
          return new Promise(() => {})
        }
        return Promise.resolve({
          ok: true as const,
          value: { operation: 'overview' as const, database: req.database, elapsedMs: 1, capabilities: { supportsWaitStats: true, canRead: true, canWrite: true } }
        })
      }),
      cancelQueryStore: vi.fn(async ids => {
        cancelledBatches.push(ids)
        return { ok: true as const, value: { cancelled: ids.length } }
      }),
      scriptObjectAction: vi.fn(),
      executeObjectAction: vi.fn()
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-h4' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: p => { if (p.kind === 'queryStore') closeCb = p.closed; return { dispose: () => {} } }
      },
      connections: connStore,
      api
    })

    const docId = service.open(connId, 'SalesDb', 'topResource')
    await vi.waitFor(() => expect(pendingRanked.length).toBe(1))
    const firstRankedId = pendingRanked[0].id

    // Changing metric supersedes the active ranked slot and cancels the first requestId immediately.
    service.setMetric(docId, 'cpuTime')
    expect(cancelledBatches.some(batch => batch.includes(firstRankedId))).toBe(true)

    // Launch 18 unslotted planXml fetches via comparePlans (simulating >16 concurrent in-flight requests), then disconnect.
    service.seedDocument({
      ...service.getSnapshot().documents[docId],
      selectedQueryId: 1,
      detail: {
        queryId: 1,
        objectId: 0,
        sqlText: 'SELECT 1',
        plans: Array.from({ length: 20 }, (_, i) => ({
          planId: i + 1, queryId: 1, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false,
          compatibilityLevel: 160, countCompiles: 1, executions: 1, metricValue: 1, avgDurationMs: 1, avgCpuMs: 1, avgLogicalReads: 1
        })),
        intervals: []
      }
    })
    for (let i = 1; i <= 18; i += 2) void service.comparePlans(docId, i, i + 1)
    cancelledBatches.length = 0

    // Dropping the connection cancels all in-flight requests in batches <= 16 and revokes canWrite.
    connStore.set([{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', lost: true } as never])
    expect(cancelledBatches.length).toBeGreaterThanOrEqual(2)
    expect(cancelledBatches.every(batch => batch.length <= queryStoreLimits.maxCancelIds)).toBe(true)
    const afterLoss = service.getSnapshot().documents[docId]
    expect(afterLoss.disconnected).toBe(true)
    expect(afterLoss.capabilities?.canWrite).toBe(false)

    closeCb?.(docId)
    service.dispose()
  })

  it('H5: invalidates stale detail/planXml/script responses and aborts comparePlans when closed mid-fetch', async () => {
    let closeCb: ((id: string) => void) | undefined
    const opened: string[] = []
    const planXmlD1 = mkDeferred<{ ok: true; value: { operation: 'planXml'; database: string; elapsedMs: number; plan: { queryId: number; planId: number; planXml: string; xmlBytes: number } } }>()
    const scriptD1 = mkDeferred<{ ok: true; value: { text: string; database: string; warnings: [] } }>()
    const scriptD2 = mkDeferred<{ ok: true; value: { text: string; database: string; warnings: [] } }>()
    let scriptCall = 0
    let planCall = 0

    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn(req => {
        if (req.operation === 'planXml') {
          planCall++
          return planXmlD1.promise
        }
        if (req.operation === 'ranked') {
          return Promise.resolve({ ok: true as const, value: { operation: 'ranked' as const, database: req.database, elapsedMs: 1, rows: [] } })
        }
        return Promise.resolve({ ok: true as const, value: { operation: 'overview' as const, database: req.database, elapsedMs: 1 } })
      }),
      cancelQueryStore: vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } })),
      scriptObjectAction: vi.fn(() => (++scriptCall === 1 ? scriptD1.promise : scriptD2.promise)),
      executeObjectAction: vi.fn()
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: kind => { opened.push(kind); return { id: 'doc-' + opened.length } as never },
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: p => { if (p.kind === 'queryStore') closeCb = p.closed; return { dispose: () => {} } }
      },
      connections: { getSnapshot: () => [{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver' } as never] },
      api
    })

    const docId = 'doc-h5'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb', view: 'regressed',
      window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rows: [], rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 107, comparePlanId: 112,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [
          { planId: 107, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 10, avgDurationMs: 10, avgCpuMs: 5, avgLogicalReads: 10 },
          { planId: 112, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 20, avgDurationMs: 20, avgCpuMs: 10, avgLogicalReads: 20 }
        ],
        intervals: []
      },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    // Script generation guard: first slow script response must NOT overwrite the newer script response.
    const s1 = service.previewActionScript(docId, 'queryStoreForcePlan', 42, 107)
    service.toggleScriptDrawer(docId)
    service.selectPlan(docId, 112)
    const s2 = service.previewActionScript(docId, 'queryStoreRemovePlan', 42, 112)
    scriptD2.resolve({ ok: true, value: { text: 'EXEC sys.sp_query_store_remove_plan @plan_id = 112;', database: 'SalesDb', warnings: [] } })
    await s2
    scriptD1.resolve({ ok: true, value: { text: 'STALE FORCE SCRIPT', database: 'SalesDb', warnings: [] } })
    await s1
    expect(service.getSnapshot().documents[docId].script.content).toEqual({
      state: 'ready',
      text: 'EXEC sys.sp_query_store_remove_plan @plan_id = 112;'
    })

    // Start planXml load, then empty loadRanked clears selection -> stale planXml must be ignored.
    const loadXmlPromise = service.loadPlanXml(docId, 42, 107)
    await service.loadRanked(docId)
    planXmlD1.resolve({ ok: true, value: { operation: 'planXml', database: 'SalesDb', elapsedMs: 1, plan: { queryId: 42, planId: 107, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } })
    await loadXmlPromise
    expect(service.getSnapshot().documents[docId].planXml).toBeUndefined()

    expect(service.getSnapshot().documents[docId].script.content.state).toBe('idle')

    // comparePlans must abort and not open a tab if document closes mid-fetch.
    const cmpD = mkDeferred<{ ok: true; value: { operation: 'planXml'; database: string; elapsedMs: number; plan: { queryId: number; planId: number; planXml: string; xmlBytes: number } } }>()
    ;(api.queryStoreQuery as ReturnType<typeof vi.fn>).mockImplementation(() => cmpD.promise)
    service.seedDocument({
      ...service.getSnapshot().documents[docId],
      selectedQueryId: 42,
      selectedPlanId: 107,
      comparePlanId: 112,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [
          { planId: 107, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 10, avgDurationMs: 10, avgCpuMs: 5, avgLogicalReads: 10 },
          { planId: 112, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 20, avgDurationMs: 20, avgCpuMs: 10, avgLogicalReads: 20 }
        ],
        intervals: []
      }
    })
    const cmpPromise = service.comparePlans(docId, 107, 112)
    closeCb?.(docId)
    cmpD.resolve({ ok: true, value: { operation: 'planXml', database: 'SalesDb', elapsedMs: 1, plan: { queryId: 42, planId: 107, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } })
    expect(await cmpPromise).toBeUndefined()
    expect(opened).not.toContain('planComparison')
    expect(planCall).toBeGreaterThanOrEqual(1)

    service.dispose()
  })

  it('H6: PlanComparison renders Query Store initialInputs without "Input unavailable" or "revision undefined"', async () => {
    const leftInput = buildComparisonInput('SalesDb', 'SQL01', 42, {
      planId: 107, queryId: 42, isForcedPlan: true, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false,
      compatibilityLevel: 160, countCompiles: 2, executions: 1200, metricValue: 41.2, avgDurationMs: 41.2, avgCpuMs: 18, avgLogicalReads: 400
    }, '<ShowPlanXML/>')
    const rightInput = buildComparisonInput('SalesDb', 'SQL01', 42, {
      planId: 112, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: true,
      compatibilityLevel: 160, countCompiles: 1, executions: 650, metricValue: 245.5, avgDurationMs: 245.5, avgCpuMs: 110, avgLogicalReads: 9800
    }, '<ShowPlanXML/>')

    const fakeWorkbench = {
      retainedPlans: new SnapshotStore({ entries: [] }),
      documents: Object.assign(new SnapshotStore({ documents: [], busy: false }), { getModel: () => undefined, isFilling: () => false, openText: vi.fn(), focusActive: vi.fn() }),
      planPreparation: { load: () => new Promise(() => {}), close: vi.fn(), evict: vi.fn(), mounted: new MountedPlans() },
      files: { open: vi.fn() },
      connections: new SnapshotStore([]),
      queryStore: new SnapshotStore({ documents: {}, comparisons: { 'tab-compare': { documentId: 'tab-compare', connectionId: connId, inputs: [leftInput, rightInput] } } })
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fakeWorkbench as never,
        children: createElement(PlanComparisonTab, { documentId: 'tab-compare' })
      }))
    })

    // What the workbench finds the page by, to give it the focus.
    expect(host.querySelector('[data-plan-comparison="tab-compare"] select')).not.toBeNull()
    expect(host.textContent).not.toContain('Input unavailable')
    expect(host.textContent).not.toContain('revision undefined')
    expect(host.textContent).toContain('Query #42 · Plan #107 (Forced)')
    expect(host.textContent).toContain('Query #42 · Plan #112')

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('M2: buildRankedTable emits pure numeric strings in Metric/Delta columns so LocalGrid sorts numerically', () => {
    const table = buildRankedTable({
      documentId: 'qs-m2', connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rowsTruncated: false, script: { open: false, size: 0.28, content: { state: 'idle', message: '' } },
      rows: [
        { queryId: 1, objectId: 0, sqlPreview: 'Q1', executions: 10, metricValue: 245.5, regressionDelta: 204.3, planCount: 2, hasForcedPlan: false, hasForceFailure: false },
        { queryId: 2, objectId: 0, sqlPreview: 'Q2', executions: 10, metricValue: 1500.25, regressionDelta: 1200.5, planCount: 2, hasForcedPlan: false, hasForceFailure: false },
        { queryId: 3, objectId: 0, sqlPreview: 'Q3', executions: 10, metricValue: 41.2, regressionDelta: 12.1, planCount: 1, hasForcedPlan: false, hasForceFailure: false }
      ]
    })

    // No unit suffixes on Metric (col 4) or Delta (col 5)
    for (const row of table.rows) {
      expect(row[4]).not.toMatch(/\b(ms|s|KB|MB)\b/)
      expect(row[5]).not.toMatch(/\b(ms|s|KB|MB)\b/)
    }
    expect(formatQueryStoreNumericCell('duration', 1500.25)).toBe('1,500.25')
    expect(formatQueryStoreNumericCell('memory', 2048.4)).toBe('2,048.4')
    expect(table.columns[5].name).toBe('Delta (ms)')

    // LocalGrid numeric sort orders 41.2 < 245.5 < 1,500.25 (not lexicographically!)
    const asc = sortOrder(table, [{ column: 4, descending: false }])
    expect(asc).toEqual([2, 0, 1])
    const deltaDesc = sortOrder(table, [{ column: 5, descending: true }])
    expect(deltaDesc).toEqual([1, 0, 2])
  })

  it('M5 & L3: exposes primary plan selector when plans > 12, resets confirmAction on plan switch, and escapes ] in ALTER DATABASE', async () => {
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-m5' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api: {
        queryStoreQuery: vi.fn(async () => ({ ok: true as const, value: { operation: 'planXml' as const, database: 'App]Db', elapsedMs: 1, plan: { queryId: 1, planId: 14, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } })),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn()
      }
    })

    const plans14 = Array.from({ length: 14 }, (_, i) => ({
      planId: i + 1, queryId: 42, isForcedPlan: i === 13, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false,
      compatibilityLevel: 160, countCompiles: 1, executions: 100, metricValue: 10 + i, avgDurationMs: 10 + i, avgCpuMs: 5, avgLogicalReads: 50
    }))

    service.seedDocument({
      documentId: 'doc-m5', connectionId: connId, serverLabel: 'SQL01', database: 'App]Db', environment: 'Production',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 100, metricValue: 20, planCount: 14, hasForcedPlan: true, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 1, comparePlanId: 2,
      detail: { queryId: 42, objectId: 0, sqlText: 'SELECT 1', plans: plans14, intervals: [] },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: 'doc-m5' }) }))
    })

    // M5: primary plan selector lists all 14 plans (including plan #14 beyond chartLimits.series = 12).
    const planSelect = host.querySelector('select[aria-label="Selected Plan"]') as HTMLSelectElement | null
    expect(planSelect).not.toBeNull()
    expect(planSelect!.options.length).toBe(14)
    expect(planSelect!.options[13].text).toContain('Plan #14 (Forced)')

    // M5: open Production confirm popover, then switch selectedPlanId -> confirm popover must close.
    const forceBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Force Plan'))
    expect(forceBtn).toBeDefined()
    await act(async () => { forceBtn!.click() })
    const question = () => document.querySelector('[role="alertdialog"]')
    expect(question()?.getAttribute('aria-label')).toBe('Force Plan')
    expect(question()?.textContent).toContain('Force plan #1 for query #42?')
    // The question belongs to the pressed button and adds nothing to the row; its safe answer has the focus.
    expect(host.querySelector('.qs-confirm-popover')).toBeNull()
    expect([...question()!.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Force Plan', 'Script Instead', 'Cancel'])
    expect(document.activeElement?.textContent).toBe('Cancel')

    await act(async () => {
      service.seedDocument({ ...service.getSnapshot().documents['doc-m5'], selectedPlanId: 2 })
    })
    expect(question()).toBeNull()

    // Removing asks everywhere, names what goes with the plan, and Cancel gives the button its focus back.
    const removeBtn = [...host.querySelectorAll('button')].find(b => b.textContent === 'Remove Plan')!
    await act(async () => { removeBtn.click() })
    expect(question()?.textContent).toContain('Remove plan #2 and its runtime statistics from Query Store?')
    await act(async () => { [...question()!.querySelectorAll('button')].find(b => b.textContent === 'Cancel')!.click() })
    expect(question()).toBeNull()
    expect(document.activeElement).toBe(removeBtn)

    // Confirmed, the red button removes the plan, and the focus stays in the page while its button goes with the plan.
    const execute = vi.spyOn(service, 'executePlanAction').mockResolvedValue(undefined as never)
    await act(async () => { removeBtn.click() })
    const confirm = [...question()!.querySelectorAll('button')].find(b => b.textContent === 'Remove Plan')!
    expect(confirm.classList.contains('danger')).toBe(true)
    await act(async () => { confirm.focus(); confirm.click() })
    expect(execute).toHaveBeenCalledExactlyOnceWith('doc-m5', 'queryStoreRemovePlan', 42, 2)
    expect(question()).toBeNull()
    expect(host.contains(document.activeElement)).toBe(true)

    // Script Instead writes the T-SQL for what was asked about, and runs nothing.
    const preview = vi.spyOn(service, 'previewActionScript').mockResolvedValue(undefined)
    execute.mockClear()
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Remove Plan')!.click() })
    await act(async () => { [...question()!.querySelectorAll('button')].find(b => b.textContent === 'Script Instead')!.click() })
    expect(preview).toHaveBeenCalledExactlyOnceWith('doc-m5', 'queryStoreRemovePlan', 42, 2)
    expect(execute).not.toHaveBeenCalled()
    expect(question()).toBeNull()
    preview.mockRestore()
    execute.mockRestore()

    // L3: when Query Store is Off, ALTER DATABASE escapes ] as ]]
    await act(async () => {
      service.seedDocument({
        ...service.getSnapshot().documents['doc-m5'],
        options: { ...service.getSnapshot().documents['doc-m5'].options!, actualState: 0, actualStateDesc: 'OFF' }
      })
    })
    expect(host.textContent).toContain('ALTER DATABASE [App]]Db] SET QUERY_STORE = ON')

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })

  it('M6: defaults availableMetrics conservatively before overview and skips loadRanked when overview fails or QS is Off', async () => {
    const ops: string[] = []
    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn(async req => {
        ops.push(req.operation)
        return {
          ok: true as const,
          value: {
            operation: 'overview' as const,
            database: req.database,
            elapsedMs: 1,
            options: {
              actualState: 0, actualStateDesc: 'OFF', desiredState: 0, desiredStateDesc: 'OFF',
              readonlyReason: 0, currentStorageSizeMb: 0, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
              intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
              queryCaptureModeDesc: 'NONE', sizeBasedCleanupModeDesc: 'AUTO'
            },
            capabilities: { supportsWaitStats: false, canRead: true, canWrite: false }
          }
        }
      }),
      scriptObjectAction: vi.fn(),
      executeObjectAction: vi.fn()
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-m6' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      // Unknown version before overview loads -> Wait Time must NOT flash.
      connections: { getSnapshot: () => [{ id: connId, server: 'sql16', name: 'SQL16', database: 'OffDb', providerId: 'sqlserver' } as never] },
      api
    })

    const docId = service.open(connId, 'OffDb', 'regressed')
    expect(service.availableMetrics(docId)).not.toContain('waitTime')
    await vi.waitFor(() => expect(service.getSnapshot().documents[docId].options?.actualState).toBe(0))
    // Because overview returned actualState === 0 (Off), refresh() must NOT issue a ranked query.
    expect(ops).toEqual(['overview'])

    service.dispose()
  })

  it('names the server in the tab, so the same database on two servers opens two tabs that differ', () => {
    const names: string[] = []
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: (_kind: unknown, name: string) => { names.push(name); return { id: name } as never },
        activate: vi.fn(), close: vi.fn(), newQuery: vi.fn() as never, focusActive: vi.fn(), registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [{ id: 'a', server: 'sql-a', database: 'AppData' }, { id: 'b', server: 'sql-b', displayName: 'Reporting', database: 'AppData' }] as never },
      api: { queryStoreQuery: () => new Promise<never>(() => {}), scriptObjectAction: vi.fn(), executeObjectAction: vi.fn() }
    })
    service.open('a', 'AppData')
    service.open('b', 'AppData')
    // Two databases of one server differ too.
    service.open('a', 'SalesArchive')
    expect(names).toEqual(['Query Store - AppData - sql-a', 'Query Store - AppData - Reporting', 'Query Store - SalesArchive - sql-a'])
    service.dispose()
  })

  it('L1: ExplorerRow rowName suppresses duplicate sublabel for Query Store folder with live chip', () => {
    const name = rowName({
      rowId: 1,
      id: 'qs-folder',
      kind: 'folder',
      folder: 'queryStore',
      label: 'Query Store',
      sublabel: 'Enabled',
      depth: 2,
      expandable: true,
      expanded: false,
      load: 'loaded'
    } as never)
    expect(name).toBe('Query Store, Query Store Enabled')
    expect(name.match(/Enabled/g)?.length).toBe(1)
  })
})

describe('Query Store Round 2 adversarial regressions (C1, M1, M2, M3, L1, L3)', () => {
  it('C1: switching plans/queries clears planXml immediately and stamps (planXmlQueryId, planXmlPlanId) to prevent PlanPreparationCache poisoning', async () => {
    const plan20D = mkDeferred<Awaited<ReturnType<QueryStoreBackendApi['queryStoreQuery']>>>()
    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn(req => {
        if (req.operation === 'planXml' && req.planId === 10) {
          return Promise.resolve({
            ok: true as const,
            value: { operation: 'planXml' as const, database: req.database, elapsedMs: 1, plan: { queryId: 42, planId: 10, planXml: '<ShowPlanXML id="plan10"/>', xmlBytes: 26 } }
          })
        }
        if (req.operation === 'planXml' && req.planId === 20) return plan20D.promise
        return Promise.resolve({
          ok: true as const,
          value: { operation: 'detail' as const, database: req.database, elapsedMs: 1, detail: { queryId: req.queryId!, objectId: 0, sqlText: 'SELECT 1', plans: [], intervals: [] } }
        })
      }),
      cancelQueryStore: vi.fn(async () => ({ ok: true as const, value: { cancelled: 1 } })),
      scriptObjectAction: vi.fn(),
      executeObjectAction: vi.fn()
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-c1' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api
    })

    const docId = 'doc-c1'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rows: [], rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 10, comparePlanId: 20,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [
          { planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 10, avgDurationMs: 10, avgCpuMs: 5, avgLogicalReads: 10 },
          { planId: 20, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 20, avgDurationMs: 20, avgCpuMs: 10, avgLogicalReads: 20 }
        ],
        intervals: []
      },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    // Load Plan #10 XML and verify atomic ownership metadata.
    await service.loadPlanXml(docId, 42, 10)
    const after10 = service.getSnapshot().documents[docId]
    expect(after10.planXml).toBe('<ShowPlanXML id="plan10"/>')
    expect(after10.planXmlQueryId).toBe(42)
    expect(after10.planXmlPlanId).toBe(10)

    // Switch to Plan #20 while its XML fetch is still in flight -> Plan #10 XML MUST be cleared immediately.
    service.selectPlan(docId, 20)
    const midSwitch = service.getSnapshot().documents[docId]
    expect(midSwitch.selectedPlanId).toBe(20)
    expect(midSwitch.planXml).toBeUndefined()
    expect(midSwitch.planXmlPlanId).toBeUndefined()
    expect(midSwitch.loadingPlanXml).toBe(true)

    // Resolve Plan #20 XML -> ownership updates atomically.
    plan20D.resolve({
      ok: true,
      value: { operation: 'planXml', database: 'SalesDb', elapsedMs: 1, plan: { queryId: 42, planId: 20, planXml: '<ShowPlanXML id="plan20"/>', xmlBytes: 26 } }
    })
    await vi.waitFor(() => expect(service.getSnapshot().documents[docId].planXmlPlanId).toBe(20))
    expect(service.getSnapshot().documents[docId].planXml).toBe('<ShowPlanXML id="plan20"/>')

    // Switching queries clears detail and planXml* immediately.
    service.selectQuery(docId, 99)
    const afterQuerySwitch = service.getSnapshot().documents[docId]
    expect(afterQuerySwitch.detail).toBeUndefined()
    expect(afterQuerySwitch.planXml).toBeUndefined()
    expect(afterQuerySwitch.planXmlQueryId).toBeUndefined()
    expect(afterQuerySwitch.planXmlPlanId).toBeUndefined()

    service.dispose()
  })

  it('M1, M3 & L1: reconnects cleanly restoring write capabilities, persists GridViewState until close, and blocks writes while disconnected', async () => {
    let closeCb: ((id: string) => void) | undefined
    class TestConnStore<T> extends SnapshotStore<T> {
      set(next: T): void { this.publish(next) }
    }
    const connStore = new TestConnStore([{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1' } as never])
    let overviewCalls = 0
    const executeSpy = vi.fn()

    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn(async req => {
        if (req.operation === 'overview') {
          overviewCalls++
          return {
            ok: true as const,
            value: {
              operation: 'overview' as const, database: req.database, elapsedMs: 1,
              options: {
                actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
                readonlyReason: 0, currentStorageSizeMb: 12, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
                intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
                queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
              },
              capabilities: { supportsWaitStats: true, canRead: true, canWrite: true }
            }
          }
        }
        return { ok: true as const, value: { operation: 'ranked' as const, database: req.database, elapsedMs: 1, rows: [] } }
      }),
      cancelQueryStore: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } })),
      scriptObjectAction: vi.fn(),
      executeObjectAction: executeSpy
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-m1' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: p => { if (p.kind === 'queryStore') closeCb = p.closed; return { dispose: () => {} } }
      },
      connections: connStore,
      api
    })

    const docId = service.open(connId, 'SalesDb', 'regressed')
    await vi.waitFor(() => expect(service.getSnapshot().documents[docId].capabilities?.canWrite).toBe(true))

    // M3: GridViewState persists across refreshes and resets only on document close.
    const gs1 = service.gridState(docId)
    gs1.topRow = 42
    expect(service.gridState(docId)).toBe(gs1)
    expect(service.gridState(docId).topRow).toBe(42)

    // Drop connection -> disconnected, canWrite false, executePlanAction blocked (L1).
    connStore.set([{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', lost: true } as never])
    expect(service.getSnapshot().documents[docId].disconnected).toBe(true)
    expect(service.getSnapshot().documents[docId].capabilities?.canWrite).toBe(false)
    expect(await service.executePlanAction(docId, 'queryStoreForcePlan', 1, 2)).toBe(false)
    expect(executeSpy).not.toHaveBeenCalled()

    // Reconnect -> automatically refreshes and restores capabilities.canWrite = true (M1).
    const beforeReconnect = overviewCalls
    connStore.set([{ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1' } as never])
    await vi.waitFor(() => {
      expect(overviewCalls).toBeGreaterThan(beforeReconnect)
      expect(service.getSnapshot().documents[docId].disconnected).toBe(false)
      expect(service.getSnapshot().documents[docId].capabilities?.canWrite).toBe(true)
    })

    // Closing document removes stored GridViewState (M3).
    closeCb?.(docId)
    expect(service.gridState(docId)).not.toBe(gs1)
    expect(service.gridState(docId).topRow).toBe(0)

    service.dispose()
  })

  it('leaves nothing on its way when a reconnect fails before the plans were read, and reads the next query', async () => {
    class Store<T> extends SnapshotStore<T> { set(next: T): void { this.publish(next) } }
    const live = (lost = false) => ({ id: connId, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1', ...lost ? { lost: true } : {} }) as never
    for (const held of ['detail', 'planXml']) {
      const connections = new Store([live()])
      let failing = false, holding = true
      const api = {
        queryStoreQuery: vi.fn(async (request: { operation: string; queryId?: number; planId?: number }) => {
          if (request.operation === held && holding) return new Promise(() => {})
          if (request.operation === 'overview') return failing ? { ok: false, error: 'The server is starting.' } : { ok: true, value: { operation: 'overview', options: { actualState: 2 }, capabilities: { canRead: true, canWrite: true } } }
          if (request.operation === 'detail') return { ok: true, value: { operation: 'detail', detail: { queryId: request.queryId, sqlText: 'SELECT 1', plans: [{ planId: 1, isForcedPlan: false, executions: 1, avgDurationMs: 1 }], intervals: [] } } }
          if (request.operation === 'planXml') return { ok: true, value: { operation: 'planXml', plan: { queryId: request.queryId, planId: request.planId, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } }
          return { ok: true, value: { operation: 'ranked', rows: [{ queryId: 7 }, { queryId: 8 }] } }
        }),
        cancelQueryStore: vi.fn(async () => ({ ok: true, value: { cancelled: 0 } })), scriptObjectAction: vi.fn(), executeObjectAction: vi.fn()
      } as unknown as QueryStoreBackendApi
      const service = new QueryStoreService({
        targetIdOf: () => undefined,
        documents: { openCustom: () => ({ id: 'doc-stranded' }) as never, activate: vi.fn(), close: vi.fn(), newQuery: vi.fn() as never, focusActive: vi.fn(), registerProvider: () => ({ dispose: () => {} }) },
        connections, api
      })
      const page = () => service.getSnapshot().documents[docId], docId = service.open(connId, 'SalesDb', 'regressed')
      await vi.waitFor(() => expect(page().rows).toHaveLength(2))
      service.selectQuery(docId, 7)
      await vi.waitFor(() => expect(held === 'detail' ? page().loadingDetail : page().loadingPlanXml, held).toBe(true))

      connections.set([live(true)])
      failing = true
      connections.set([live()])
      await vi.waitFor(() => expect(page().overviewError, held).toBeDefined())
      expect(page(), held).toMatchObject({ disconnected: false, selectedQueryId: 7, loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false })
      expect([page().rows.length, !!page().detail, page().planXml], held).toEqual([2, held === 'planXml', undefined])

      // The error stays, and another query is on its way from the moment it is chosen until its plan is there.
      holding = false
      service.selectQuery(docId, 8)
      expect([page().selectedQueryId, page().loadingDetail], held).toEqual([8, true])
      await vi.waitFor(() => expect(page().planXmlQueryId, held).toBe(8))
      expect([page().detail?.queryId, !!page().overviewError], held).toEqual([8, true])
      service.dispose()
    }
  })

  it('follows its server to a new connection, with the comparisons opened from it, but never to another server', async () => {
    class Store<T> extends SnapshotStore<T> { set(next: T): void { this.publish(next) } }
    const targets: Record<string, string> = { [connId]: 'target-1', 'conn-new': 'target-1', 'conn-other': 'target-2' }
    const live = (id: string, lost = false) => ({ id, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1', ...lost ? { lost: true } : {} }) as never
    const connections = new Store([live(connId)]), tabs = new Store<Record<string, string>>({})
    const providers = new Map<string, CustomDocumentProvider>(), asked: string[] = []
    const plan = (planId: number) => ({ planId, isForcedPlan: false, executions: 1, avgDurationMs: 1 })
    const api = {
      queryStoreQuery: vi.fn(async (request: { operation: string; connectionId: string; planId?: number }) => {
        asked.push(`${request.operation}@${request.connectionId}`)
        if (request.operation === 'overview') return { ok: true, value: { operation: 'overview', options: { actualState: 2 }, capabilities: { canRead: true, canWrite: true } } }
        if (request.operation === 'planXml') return { ok: true, value: { operation: 'planXml', plan: { queryId: 7, planId: request.planId, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } }
        return { ok: true, value: { operation: 'ranked', rows: [] } }
      }),
      cancelQueryStore: vi.fn(async () => ({ ok: true, value: { cancelled: 0 } })), scriptObjectAction: vi.fn(), executeObjectAction: vi.fn()
    } as unknown as QueryStoreBackendApi
    let opened = 0
    const focus = vi.fn()
    const service = new QueryStoreService({
      focus,
      documents: {
        openCustom: (_kind: string, _title: string, connectionId: string) => { const id = `tab-${++opened}`; tabs.set({ ...tabs.getSnapshot(), [id]: connectionId }); return { id } as never },
        activate: vi.fn(), close: vi.fn(), newQuery: vi.fn() as never, focusActive: vi.fn(),
        get: (id: string) => ({ id, connectionId: tabs.getSnapshot()[id] }) as never, subscribe: listener => tabs.subscribe(listener),
        registerProvider: provider => { providers.set(provider.kind, provider); return { dispose: () => {} } }
      },
      connections, targetIdOf: id => targets[id], api
    })
    const store = service.open(connId, 'SalesDb', 'regressed')
    await vi.waitFor(() => { expect(asked).toContain(`ranked@${connId}`); expect(service.getSnapshot().documents[store].loadingRanked).toBe(false) })
    service.seedDocument({ ...service.getSnapshot().documents[store], selectedQueryId: 7, detail: { queryId: 7, sqlText: 'SELECT 1', plans: [plan(1), plan(2)] } as never })
    const comparison = (await service.comparePlans(store, 1, 2))!
    expect(comparison).toBeDefined()
    // Each page takes the focus its tab is given.
    providers.get('queryStore')!.focus(store)
    providers.get('planComparison')!.focus(comparison)
    expect(focus.mock.calls).toEqual([[store], [comparison]])
    // TargetService asks each page's provider before it moves the tab.
    expect(providers.get('queryStore')!.canFollowTarget!(store, 'target-1')).toBe(true)
    expect(providers.get('queryStore')!.canFollowTarget!(store, 'target-2')).toBe(false)
    expect(providers.get('planComparison')!.canFollowTarget!(comparison, 'target-1')).toBe(true)

    connections.set([live(connId, true), live('conn-new'), live('conn-other')])
    expect(service.getSnapshot().documents[store].disconnected).toBe(true)
    asked.length = 0
    tabs.set({ [store]: 'conn-other', [comparison]: 'conn-other' })
    expect(service.getSnapshot().documents[store]).toMatchObject({ connectionId: connId, disconnected: true })
    tabs.set({ [store]: 'conn-new', [comparison]: 'conn-new' })
    expect(service.getSnapshot().documents[store]).toMatchObject({ connectionId: 'conn-new', disconnected: false })
    expect(service.getSnapshot().comparisons[comparison].connectionId).toBe('conn-new')
    await vi.waitFor(() => expect(asked).toEqual(expect.arrayContaining(['overview@conn-new', 'ranked@conn-new'])))
    expect(asked.every(call => call.endsWith('@conn-new'))).toBe(true)
    // Its server turned out to be one that is open already: both pages are that target's now.
    for (const [kind, page] of [['queryStore', store], ['planComparison', comparison]]) {
      const provider = providers.get(kind)!
      expect([provider.coalesceTarget!(page, 'target-2', 'target-3'), provider.coalesceTarget!(page, 'target-1', 'target-3')], kind).toEqual([false, true])
      expect([provider.canFollowTarget!(page, 'target-1'), provider.canFollowTarget!(page, 'target-3')], kind).toEqual([false, true])
    }
    providers.get('queryStore')!.closed(store)
    expect(providers.get('queryStore')!.canFollowTarget!(store, 'target-3')).toBe(false)
    service.dispose()
  })

  it('drops what the old connection was reading, and its plans, when a page moves before that connection is marked lost', async () => {
    class Store<T> extends SnapshotStore<T> { set(next: T): void { this.publish(next) } }
    const live = (id: string) => ({ id, server: 'sql01', name: 'SQL01', database: 'SalesDb', providerId: 'sqlserver', serverVersion: '16.0.4150.1' }) as never
    const connections = new Store([live(connId), live('conn-new')]), tabs = new Store<Record<string, string>>({})
    let hold = false
    const late: { readonly requestId: string; readonly answer: () => void }[] = [], plansRead: string[] = []
    const row = (queryId: number) => ({ queryId, planCount: 1, executions: 1 })
    const api = {
      queryStoreQuery: vi.fn(async (request: { operation: string; connectionId: string; requestId: string; planId?: number }) => {
        if (request.operation === 'overview') return { ok: true, value: { operation: 'overview', options: { actualState: 2 }, capabilities: { canRead: true, canWrite: true } } }
        if (request.operation === 'planXml') {
          plansRead.push(request.connectionId)
          return { ok: true, value: { operation: 'planXml', plan: { queryId: 7, planId: request.planId, planXml: '<ShowPlanXML/>', xmlBytes: 14 } } }
        }
        if (request.operation !== 'ranked') return { ok: false, error: 'Not read here.' }
        if (hold && request.connectionId === connId) await new Promise<void>(resolve => late.push({ requestId: request.requestId, answer: resolve }))
        return { ok: true, value: { operation: 'ranked', rows: request.connectionId === connId && hold ? [row(666)] : [] } }
      }),
      cancelQueryStore: vi.fn(async () => ({ ok: true, value: { cancelled: 1 } })), scriptObjectAction: vi.fn(), executeObjectAction: vi.fn()
    } as unknown as QueryStoreBackendApi
    const service = new QueryStoreService({
      documents: {
        openCustom: (_kind: string, _title: string, connectionId: string) => { tabs.set({ page: connectionId }); return { id: 'page' } as never },
        activate: vi.fn(), close: vi.fn(), newQuery: vi.fn() as never, focusActive: vi.fn(),
        get: (id: string) => ({ id, connectionId: tabs.getSnapshot()[id] }) as never, subscribe: listener => tabs.subscribe(listener),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections, targetIdOf: () => 'target-1', api
    })
    const page = service.open(connId, 'SalesDb', 'regressed'), state = () => service.getSnapshot().documents[page]
    await vi.waitFor(() => { expect(api.queryStoreQuery).toHaveBeenCalledWith(expect.objectContaining({ operation: 'ranked' })); expect(state().loadingRanked).toBe(false) })
    await service.loadPlanXml(page, 7, 1)
    await service.loadPlanXml(page, 7, 1)
    expect(plansRead).toEqual([connId])

    hold = true
    const shown: number[] = []
    service.subscribe(() => shown.push(...state().rows.map(item => item.queryId)))
    const reading = service.loadRanked(page)
    await vi.waitFor(() => expect(late).toHaveLength(1))
    expect(state()).toMatchObject({ disconnected: false, loadingRanked: true })
    tabs.set({ page: 'conn-new' })
    expect(state()).toMatchObject({ connectionId: 'conn-new', disconnected: false })
    expect(api.cancelQueryStore).toHaveBeenCalledWith([late[0].requestId])
    late[0].answer()
    await reading
    await vi.waitFor(() => {
      expect(api.queryStoreQuery).toHaveBeenCalledWith(expect.objectContaining({ operation: 'ranked', connectionId: 'conn-new' }))
      expect(state().loadingRanked).toBe(false)
    })
    expect(shown).toEqual([])
    // The other connection's plan is read again, not taken from what the old one had answered.
    await service.loadPlanXml(page, 7, 1)
    expect(plansRead).toEqual([connId, 'conn-new'])
    service.dispose()
  })

  it('M2 & L3: surfaces refresh errors when stale rows exist and gates control reloads + Overview jump buttons when Query Store is Off', async () => {
    const querySpy = vi.fn(async () => ({ ok: true as const, value: { operation: 'ranked' as const, database: 'OffDb', elapsedMs: 1, rows: [] } }))
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-m2' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api: { queryStoreQuery: querySpy, scriptObjectAction: vi.fn(), executeObjectAction: vi.fn() }
    })

    const docId = 'doc-m2'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rankedError: { code: 'TIMEOUT', message: 'Query Store read timed out.', retryable: true },
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 10, metricValue: 15, planCount: 1, hasForcedPlan: false, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42,
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })

    // M2: error pill + popover InlineError with Retry are surfaced alongside stale rows.
    expect(host.textContent).toContain('Refresh failed')
    expect(document.body.textContent).toContain('Query Store read timed out.')
    expect(document.body.textContent).toContain('Retry')

    // L3: switch to Overview with actualState === 0 (Off) -> jump buttons disabled and control setters skip loadRanked.
    await act(async () => {
      service.seedDocument({
        ...service.getSnapshot().documents[docId],
        view: 'overview',
        rankedError: undefined,
        options: { ...service.getSnapshot().documents[docId].options!, actualState: 0, actualStateDesc: 'OFF' }
      })
    })
    const jumpButtons = [...host.querySelectorAll('.qs-overview-jumps button')] as HTMLButtonElement[]
    expect(jumpButtons.length).toBe(4)
    expect(jumpButtons.every(b => b.disabled)).toBe(true)

    querySpy.mockClear()
    await act(async () => {
      service.setWindow(docId, '24h')
      service.setMetric(docId, 'cpuTime')
      service.setStatistic(docId, 'max')
      service.submitTrackedSearch(docId)
    })
    expect(querySpy).not.toHaveBeenCalled()

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })
})

describe('Query Store Round 3 adversarial regressions (M1, L1, L2)', () => {
  it('M1: loadOverview transitioning actualState -> 0 clears stale rows/detail/planXml/rankedError and renders Query Store is Off', async () => {
    const cancelled: (readonly string[])[] = []
    const api: QueryStoreBackendApi = {
      queryStoreQuery: vi.fn((req): ReturnType<QueryStoreBackendApi['queryStoreQuery']> => {
        if (req.operation === 'overview') {
          return Promise.resolve({
            ok: true as const,
            value: {
              operation: 'overview' as const,
              database: req.database,
              elapsedMs: 2,
              options: {
                actualState: 0, actualStateDesc: 'OFF', desiredState: 0, desiredStateDesc: 'OFF',
                readonlyReason: 0, currentStorageSizeMb: 0, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
                intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
                queryCaptureModeDesc: 'NONE', sizeBasedCleanupModeDesc: 'AUTO'
              },
              capabilities: { supportsWaitStats: true, canRead: true, canWrite: false }
            }
          })
        }
        return new Promise(() => {})
      }),
      cancelQueryStore: vi.fn(async ids => { cancelled.push(ids); return { ok: true as const, value: { cancelled: ids.length } } }),
      scriptObjectAction: vi.fn(),
      executeObjectAction: vi.fn()
    }

    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-r3-m1' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api
    })

    const docId = 'doc-r3-m1'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rankedError: { code: 'TIMEOUT', message: 'Stale timeout error', retryable: true },
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 10, metricValue: 15, planCount: 1, hasForcedPlan: false, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 10, planXml: '<ShowPlanXML/>', planXmlBytes: 14, planXmlQueryId: 42, planXmlPlanId: 10,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [{ planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 15, avgDurationMs: 15, avgCpuMs: 5, avgLogicalReads: 20 }],
        intervals: []
      },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    // Start an in-flight ranked query, then loadOverview reports actualState === 0 (Off).
    void service.loadRanked(docId)
    await service.loadOverview(docId)

    const after = service.getSnapshot().documents[docId]
    expect(cancelled.length).toBeGreaterThanOrEqual(1)
    expect(after.options?.actualState).toBe(0)
    expect(after.rows).toEqual([])
    expect(after.rankedError).toBeUndefined()
    expect(after.selectedQueryId).toBeUndefined()
    expect(after.detail).toBeUndefined()
    expect(after.planXml).toBeUndefined()

    // Even if a stale rankedError is somehow set alongside actualState === 0, QueryStoreDocument renders "Query Store is Off".
    service.seedDocument({ ...after, rankedError: { code: 'SQL_ERROR', message: 'Stale error', retryable: true } })
    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    expect(host.textContent).toContain('Query Store is Off')
    expect(host.textContent).not.toContain('Stale error')

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })

  it('L1 & L2: deliverActionScript checks clipboard/save results + re-reads latest state; confirmAction clears when canWrite drops', async () => {
    const saveCopy = vi.fn(async () => undefined)
    const writeClipboardText = vi.fn(async () => ({ ok: false as const, error: 'Clipboard denied' }))
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-r3-l1' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      files: { saveCopy },
      api: {
        queryStoreQuery: vi.fn(),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn(),
        writeClipboardText
      }
    })

    const docId = 'doc-r3-l1'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb', environment: 'Production',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 10, metricValue: 15, planCount: 1, hasForcedPlan: false, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 10,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [{ planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 15, avgDurationMs: 15, avgCpuMs: 5, avgLogicalReads: 20 }],
        intervals: []
      },
      script: { open: true, size: 0.28, action: 'queryStoreForcePlan', queryId: 42, planId: 10, content: { state: 'ready', text: 'EXEC sys.sp_query_store_force_plan @query_id = 42, @plan_id = 10;' } }
    })

    // L1: failed clipboard write and cancelled file save must NOT set success notices.
    await service.deliverActionScript(docId, 'clipboard')
    expect(writeClipboardText).toHaveBeenCalledOnce()
    expect(service.getSnapshot().documents[docId].script.notice).toBeUndefined()
    await service.deliverActionScript(docId, 'file')
    expect(saveCopy).toHaveBeenCalledOnce()
    expect(service.getSnapshot().documents[docId].script.notice).toBeUndefined()

    // L2: losing canWrite clears an open confirmAction popover immediately.
    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    const forceBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Force Plan'))
    await act(async () => { forceBtn!.click() })
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()

    await act(async () => {
      service.seedDocument({
        ...service.getSnapshot().documents[docId],
        capabilities: { supportsWaitStats: true, canRead: true, canWrite: false, writeBlockedReason: 'Read-only.' }
      })
    })
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })

  it('PR #984 #8: surfaces sqlTruncated, plansTruncated, and intervalsTruncated chips + Open SQL truncation note', async () => {
    const newQuery = vi.fn()
    const notify = vi.fn()
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-trunc' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      notifications: { notify },
      api: { queryStoreQuery: vi.fn(), scriptObjectAction: vi.fn(), executeObjectAction: vi.fn() }
    })

    const docId = 'doc-trunc'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '7d', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 10, metricValue: 15, planCount: 100, hasForcedPlan: false, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 10,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1 /* truncated */',
        sqlTruncated: true, plansTruncated: true, intervalsTruncated: true,
        plans: [{ planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 15, avgDurationMs: 15, avgCpuMs: 5, avgLogicalReads: 20 }],
        intervals: []
      },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    // Open SQL includes an explicit truncation comment note and notifies when sqlTruncated is true.
    service.openSqlInQueryTab(docId)
    expect(newQuery).toHaveBeenCalledTimes(1)
    expect(String(newQuery.mock.calls[0][0])).toContain('NOTE: SQL text was truncated at 262,144 characters')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ key: 'queryStore.openSql.truncated' }))

    // QueryStoreDocument renders the zero-shift Truncated chip and details all 3 truncation reasons when opened.
    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    const truncBtn = host.querySelector('button[aria-label*="Query Store detail truncated"]') as HTMLButtonElement | null
    expect(truncBtn).not.toBeNull()
    await act(async () => { truncBtn!.click() })
    expect(document.body.textContent).toContain('SQL text truncated at 262,144 characters')
    expect(document.body.textContent).toContain('Plans list capped at the top 100 plans')
    expect(document.body.textContent).toContain('Timeline capped to the latest 100 statistics intervals')

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })

  it('PR #984 #9: relabeling a server to Production after open() triggers live confirmation before Force/Unforce', async () => {
    let conns = [{ id: connId, server: 'SQL01', environment: 'Development', productVersion: '16.0.4150.1', engineEdition: 3, lost: false }]
    const listeners = new Set<() => void>()
    const setConns = (next: typeof conns) => { conns = next; for (const fn of listeners) fn() }
    const executeObjectAction = vi.fn(async () => ({ ok: true as const, value: { steps: [{ status: 'done' as const, title: 'ok' }], messages: [], elapsedMs: 1 } }))
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-relabel' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => conns as never, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } } },
      api: {
        queryStoreQuery: vi.fn(async req => {
          if (req.operation === 'overview') {
            return {
              ok: true as const,
              value: {
                operation: 'overview' as const, database: 'SalesDb', elapsedMs: 1,
                options: {
                  actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
                  readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
                  intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
                  queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
                },
                capabilities: { supportsWaitStats: true, canRead: true, canWrite: true }
              }
            }
          }
          if (req.operation === 'ranked') {
            return { ok: true as const, value: { operation: 'ranked' as const, database: 'SalesDb', elapsedMs: 1, rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 10, metricValue: 15, planCount: 1, hasForcedPlan: false, hasForceFailure: false }] } }
          }
          if (req.operation === 'detail') {
            return { ok: true as const, value: { operation: 'detail' as const, database: 'SalesDb', elapsedMs: 1, detail: { queryId: 42, objectId: 0, sqlText: 'SELECT 1', plans: [{ planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 10, metricValue: 15, avgDurationMs: 15, avgCpuMs: 5, avgLogicalReads: 20 }], intervals: [] } } }
          }
          return { ok: true as const, value: { operation: 'planXml' as const, database: 'SalesDb', elapsedMs: 1, error: { code: 'NOT_FOUND' as const, message: 'No XML in unit test', retryable: false } } }
        }),
        scriptObjectAction: vi.fn(),
        executeObjectAction
      }
    })

    const docId = service.open(connId, 'SalesDb')
    expect(service.isProduction(docId)).toBe(false)
    await vi.waitFor(() => expect(service.getSnapshot().documents[docId].selectedPlanId).toBe(10))

    // Relabel the server to Production AFTER open().
    setConns([{ id: connId, server: 'SQL01', environment: 'Production', productVersion: '16.0.4150.1', engineEdition: 3, lost: false }])
    expect(service.isProduction(docId)).toBe(true)
    expect(service.getSnapshot().documents[docId].environment).toBe('Production')

    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    const forceBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Force Plan'))
    await act(async () => { forceBtn!.click() })
    expect(executeObjectAction).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(' SalesDb is a production database.')

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })

  it('PR #984 #10: setWindow, setMetric, and setStatistic each send exactly 1 ranked + 1 detail request with 0 cancels', async () => {
    const ops: string[] = []
    const cancels: string[][] = []
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: 'doc-no-dup' }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api: {
        queryStoreQuery: vi.fn(async req => {
          ops.push(req.operation)
          if (req.operation === 'ranked') {
            return { ok: true as const, value: { operation: 'ranked' as const, database: 'SalesDb', elapsedMs: 1, rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 5, metricValue: 10, planCount: 1, hasForcedPlan: false, hasForceFailure: false }] } }
          }
          if (req.operation === 'detail') {
            return { ok: true as const, value: { operation: 'detail' as const, database: 'SalesDb', elapsedMs: 1, detail: { queryId: 42, objectId: 0, sqlText: 'SELECT 1', plans: [{ planId: 10, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 10, avgDurationMs: 10, avgCpuMs: 4, avgLogicalReads: 12 }], intervals: [] } } }
          }
          return { ok: true as const, value: { operation: 'planXml' as const, database: 'SalesDb', elapsedMs: 1, error: { code: 'NOT_FOUND' as const, message: 'No XML in unit test', retryable: false } } }
        }),
        cancelQueryStore: vi.fn(async ids => { cancels.push([...ids]); return { ok: true as const, value: { cancelled: ids.length } } }),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn()
      }
    })

    const docId = 'doc-no-dup'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'regressed', window: '1h', metric: 'duration', statistic: 'avg', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 30, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [{ queryId: 42, objectId: 0, sqlPreview: 'SELECT 1', executions: 5, metricValue: 10, planCount: 1, hasForcedPlan: false, hasForceFailure: false }],
      rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 10,
      planXml: '<ShowPlanXML/>', planXmlBytes: 14, planXmlQueryId: 42, planXmlPlanId: 10,
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    for (const run of [
      () => service.setWindow(docId, '24h'),
      () => service.setMetric(docId, 'cpuTime'),
      () => service.setStatistic(docId, 'max')
    ]) {
      ops.length = 0
      cancels.length = 0
      run()
      await vi.waitFor(() => expect(ops).toEqual(['ranked', 'detail']))
      expect(cancels).toEqual([])
    }
    service.dispose()
  })

  it('PR #984 #11: plan XML cache evicts globally by bytes across dashboards and skips oversized plans', async () => {
    let fetches = 0
    const sizes = new Map<number, number>([
      [1, 600],
      [2, 600],
      [3, 900],
      [4, 500]
    ])
    let closedCallback: ((id: string) => void) | undefined
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: (_k, title) => ({ id: title }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: p => { if (p.kind === 'queryStore') closedCallback = p.closed; return { dispose: () => {} } }
      },
      connections: { getSnapshot: () => [] },
      planCacheMaxBytes: 1000,
      planCacheMaxEntryBytes: 800,
      api: {
        queryStoreQuery: vi.fn(async req => {
          fetches++
          const bytes = sizes.get(req.planId ?? 1) ?? 100
          return { ok: true as const, value: { operation: 'planXml' as const, database: req.database, elapsedMs: 1, plan: { queryId: req.queryId!, planId: req.planId!, planXml: `<P id="${req.planId}"/>`, xmlBytes: bytes } } }
        }),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn()
      }
    })

    const baseDoc = (documentId: string, database: string) => ({
      documentId, connectionId: connId, serverLabel: 'SQL01', database,
      view: 'regressed' as const, window: '1h' as const, metric: 'duration' as const, statistic: 'avg' as const, searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      rows: [], rowsTruncated: false, script: { open: false, size: 0.28, content: { state: 'idle' as const, message: '' } }
    })
    service.seedDocument(baseDoc('doc-a', 'DbA'))
    service.seedDocument(baseDoc('doc-b', 'DbB'))

    await service.loadPlanXml('doc-a', 1, 1)
    expect(fetches).toBe(1)
    expect(service.cachedPlanXmlBytes).toBe(600)
    await service.loadPlanXml('doc-a', 1, 1)
    expect(fetches).toBe(1)

    await service.loadPlanXml('doc-a', 1, 3)
    expect(fetches).toBe(2)
    expect(service.cachedPlanXmlBytes).toBe(600)
    await service.loadPlanXml('doc-a', 1, 3)
    expect(fetches).toBe(3)

    await service.loadPlanXml('doc-b', 1, 2)
    expect(service.cachedPlanXmlBytes).toBe(600)
    await service.loadPlanXml('doc-a', 1, 1)
    expect(fetches).toBe(5)
    expect(service.cachedPlanXmlBytes).toBe(600)

    closedCallback?.('doc-a')
    expect(service.cachedPlanXmlBytes).toBe(0)
    service.dispose()
  })

  it('PR #984 Nit #2 & #7: open() matches database names case-sensitively and queryStoreChips supports Enabled / Read-only database / Off', () => {
    let seq = 0
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: () => ({ id: `doc-cs-${++seq}` }) as never,
        activate: vi.fn(),
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: () => ({ dispose: () => {} })
      },
      connections: { getSnapshot: () => [] },
      api: {
        queryStoreQuery: vi.fn(async () => ({ ok: true as const, value: { operation: 'overview' as const, database: 'Sales', elapsedMs: 1 } })),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn()
      }
    })
    const upper = service.open(connId, 'Sales')
    const lower = service.open(connId, 'sales')
    const upperAgain = service.open(connId, 'Sales')
    expect(upper).not.toBe(lower)
    expect(upperAgain).toBe(upper)
    service.dispose()

    const enabledChips = queryStoreChips('Enabled')
    expect(enabledChips).toHaveLength(1)
    expect(enabledChips[0]).toMatchObject({ label: 'Enabled', tone: 'success', words: 'Query Store Enabled' })
    const roChips = queryStoreChips('Read-only database')
    expect(roChips).toHaveLength(1)
    expect(roChips[0]).toMatchObject({ label: 'Read-only database', tone: 'warning' })
  })

  it('PR #984 Round 2: coerces Regressed 30d -> 7d, limits Wait Time to Total/Avg, bounds search maxLength, counts comparisons in byte budget, and uses database quick pick', async () => {
    expect(availableQueryStoreWindows('regressed')).toEqual(queryStoreRegressedWindows)
    expect(availableQueryStoreWindows('regressed')).not.toContain('30d')
    expect(availableQueryStoreWindows('topResource')).toContain('30d')
    expect(availableQueryStoreStatistics('waitTime')).toEqual(queryStoreWaitStatistics)
    expect(availableQueryStoreStatistics('duration')).toEqual(queryStoreStatistics)

    let cmpClosed: ((id: string) => void) | undefined
    let seq = 0
    const notices: { severity: string; message: string; key?: string }[] = []
    const openedCustom: string[] = []
    const openCustomSet = new Set<string>()
    const activate = vi.fn()
    const service = new QueryStoreService({
      targetIdOf: () => undefined,
      documents: {
        openCustom: kind => { const id = `${kind}-${++seq}`; openedCustom.push(id); openCustomSet.add(id); return { id } as never },
        activate,
        get: id => openCustomSet.has(id) ? ({ id } as never) : undefined,
        close: vi.fn(),
        newQuery: vi.fn() as never,
        focusActive: vi.fn(),
        registerProvider: p => { if (p.kind === 'planComparison') cmpClosed = p.closed; return { dispose: () => {} } }
      },
      connections: { getSnapshot: () => [] },
      notifications: { notify: (n: { severity: string; message: string; key?: string }) => { notices.push({ severity: n.severity, message: n.message, key: n.key }); return notices.length } },
      planCacheMaxBytes: 1000,
      planCacheMaxEntryBytes: 800,
      api: {
        queryStoreQuery: vi.fn(async req => {
          if (req.operation === 'planXml') {
            return { ok: true as const, value: { operation: 'planXml' as const, database: req.database, elapsedMs: 1, plan: { queryId: req.queryId!, planId: req.planId!, planXml: `<P id="${req.planId}"/>`, xmlBytes: 400 } } }
          }
          return { ok: true as const, value: { operation: 'ranked' as const, database: req.database, elapsedMs: 1, rows: [] } }
        }),
        scriptObjectAction: vi.fn(),
        executeObjectAction: vi.fn()
      }
    })

    const docId = 'doc-r2'
    service.seedDocument({
      documentId: docId, connectionId: connId, serverLabel: 'SQL01', database: 'SalesDb',
      view: 'topResource', window: '30d', metric: 'duration', statistic: 'max', searchText: '',
      loadingOverview: false, loadingRanked: false, loadingDetail: false, loadingPlanXml: false, executingAction: false,
      options: {
        actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE',
        readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900,
        intervalLengthMinutes: 60, staleQueryThresholdDays: 7, maxPlansPerQuery: 200,
        queryCaptureModeDesc: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO'
      },
      capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
      rows: [], rowsTruncated: false, selectedQueryId: 42, selectedPlanId: 1, comparePlanId: 2,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [
          { planId: 1, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 10, avgDurationMs: 10, avgCpuMs: 4, avgLogicalReads: 12 },
          { planId: 2, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 20, avgDurationMs: 20, avgCpuMs: 8, avgLogicalReads: 24 }
        ],
        intervals: []
      },
      script: { open: false, size: 0.28, content: { state: 'idle', message: '' } }
    })

    // Switching to Regressed coerces 30d -> 7d; switching to Wait Time coerces max -> avg.
    service.setView(docId, 'regressed')
    expect(service.getSnapshot().documents[docId].window).toBe('7d')
    service.setWindow(docId, '30d')
    expect(service.getSnapshot().documents[docId].window).toBe('7d')
    service.setMetric(docId, 'waitTime')
    expect(service.getSnapshot().documents[docId].statistic).toBe('avg')
    service.setStatistic(docId, 'max')
    expect(service.getSnapshot().documents[docId].statistic).toBe('avg')

    // Tracked search input enforces maxLength = queryStoreLimits.maxSearchChars (200), and Regressed empty state notes retention when staleQueryThresholdDays < lookback.
    const activeTheme = resolveBuiltin('dark')
    const fakeWorkbench = {
      queryStore: service,
      documents: { newQuery: vi.fn(), focusActive: vi.fn() },
      theme: new SnapshotStore({ revision: 1, preference: { mode: 'dark', dark: 'varia-dark', light: 'varia-light' }, active: activeTheme, fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }),
      commands: { execute: vi.fn() },
      platform: 'win32',
      settings: new SnapshotStore({ values: {} })
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fakeWorkbench as never, children: createElement(QueryStoreDocument, { documentId: docId }) }))
    })
    const statSelect = host.querySelector('select[aria-label="Statistic"]') as HTMLSelectElement
    expect([...statSelect.options].map(o => o.value)).toEqual(['total', 'avg'])
    const winSelect = host.querySelector('select[aria-label="Time Window"]') as HTMLSelectElement
    expect([...winSelect.options].map(o => o.value)).not.toContain('30d')
    expect(host.textContent).toContain('STALE_QUERY_THRESHOLD_DAYS')

    await act(async () => { service.setView(docId, 'tracked') })
    const searchInput = host.querySelector('input[aria-label="Query ID or SQL Text"]') as HTMLInputElement
    expect(searchInput.maxLength).toBe(queryStoreLimits.maxSearchChars)

    await act(async () => { root.unmount() })
    host.remove()

    // Plan Comparison XMLs count against the global 64 MiB (here 1000-byte) budget, deduplicate existing pairs, and free bytes on tab close.
    service.seedDocument({
      ...service.getSnapshot().documents[docId],
      selectedQueryId: 42,
      selectedPlanId: 1,
      comparePlanId: 2,
      detail: {
        queryId: 42, objectId: 0, sqlText: 'SELECT 1',
        plans: [
          { planId: 1, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 10, avgDurationMs: 10, avgCpuMs: 4, avgLogicalReads: 12 },
          { planId: 2, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 20, avgDurationMs: 20, avgCpuMs: 8, avgLogicalReads: 24 },
          { planId: 3, queryId: 42, isForcedPlan: false, forceFailureCount: 0, isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, executions: 5, metricValue: 30, avgDurationMs: 30, avgCpuMs: 12, avgLogicalReads: 36 }
        ],
        intervals: []
      }
    })
    const closeCmp = (id: string) => { openCustomSet.delete(id); cmpClosed?.(id) }
    await service.loadPlanXml(docId, 42, 1)
    expect(service.cachedPlanXmlBytes).toBe(400)
    const cmpTabId = await service.comparePlans(docId, 1, 2)
    expect(cmpTabId).toBeDefined()
    // 2 * 400 = 800 bytes held by comparison tab, so LRU cache (400 + 400) must evict to keep retained <= 1000.
    expect(service.retainedPlanXmlBytes).toBeLessThanOrEqual(1000)
    expect(service.cachedPlanXmlBytes).toBe(0)
    expect(service.retainedPlanXmlBytes).toBe(800)

    // Re-calling comparePlans(docId, 1, 2) activates the existing comparison tab without opening a duplicate, double-charging, or refusing.
    const openedBeforeReuse = openedCustom.length
    const activateCallsBeforeReuse = activate.mock.calls.length
    const reusedCmpId = await service.comparePlans(docId, 1, 2)
    expect(reusedCmpId).toBe(cmpTabId)
    expect(openedCustom.length).toBe(openedBeforeReuse)
    expect(activate.mock.calls.length).toBe(activateCallsBeforeReuse + 1)
    expect(activate).toHaveBeenLastCalledWith(cmpTabId)
    expect(service.retainedPlanXmlBytes).toBe(800)
    expect(notices.some(n => n.key === 'queryStore.compare.budgetExceeded')).toBe(false)

    // Opening a distinct pair (1 vs 3; 800 + 800 = 1600 > 1000) is refused, notifies the user about the 64 MiB Showplan budget,
    // does not open a second tab, and keeps retainedPlanXmlBytes <= 1000.
    const openedBeforeSecond = openedCustom.length
    const refusedCmpId = await service.comparePlans(docId, 1, 3)
    expect(refusedCmpId).toBeUndefined()
    expect(openedCustom.length).toBe(openedBeforeSecond)
    expect(service.retainedPlanXmlBytes).toBe(800)
    expect(notices.some(n => n.severity === 'warning' && n.key === 'queryStore.compare.budgetExceeded' && n.message.includes('64 MiB'))).toBe(true)

    // Closing the (1, 2) comparison tab frees its bytes so comparing (1, 3) succeeds.
    closeCmp(cmpTabId!)
    expect(service.retainedPlanXmlBytes).toBe(0)
    const distinctCmpId = await service.comparePlans(docId, 1, 3)
    expect(distinctCmpId).toBeDefined()
    expect(distinctCmpId).not.toBe(cmpTabId)
    expect(service.retainedPlanXmlBytes).toBe(800)
    closeCmp(distinctCmpId!)
    expect(service.retainedPlanXmlBytes).toBe(0)

    service.dispose()

    // queryStoreContribution resolves node.ref.object.database for tables/schemas inside a DB, never falls back to master,
    // and opens a database quick pick excluding master/tempdb when no user DB is focused.
    let handler: ((args?: unknown) => void) | undefined
    const openedTargets: Array<[string, string, string]> = []
    let quickPickOpts: { items: unknown; onDidAccept?: (item: { id: string }) => void } | undefined
    let selectedNode: unknown
    const focusActive = vi.fn()
    const disposeContrib = queryStoreContribution({
      commands: { register: (_id: string, spec: { run: (args?: unknown) => void }) => { handler = spec.run; return { dispose: () => {} } } } as never,
      queryStore: { open: (c: string, db: string, view: string) => { openedTargets.push([c, db, view]); return 'doc' } } as never,
      explorer: { getSnapshot: () => ({ selected: 'sel' }), menuNode: () => selectedNode } as never,
      documents: { active: { connectionId: connId, database: 'master' }, focusActive } as never,
      connections: {
        getSnapshot: () => [{ id: connId, server: 'sql01', database: 'master', providerId: 'sqlserver' }],
        isLiveSqlServer: (id: string) => id === connId,
        isLive: (id: string) => id === connId
      } as never,
      quickInput: { show: (opts: typeof quickPickOpts) => { quickPickOpts = opts } } as never,
      databaseList: {
        getSnapshot: () => new Map([[connId, [
          { name: 'master', isSystem: true, isSnapshot: false },
          { name: 'tempdb', isSystem: true, isSnapshot: false },
          { name: 'SalesDb', isSystem: false, isSnapshot: false }
        ]]]),
        ensure: vi.fn()
      } as never
    })

    // Table node inside AnalyticsDb -> opens AnalyticsDb directly.
    selectedNode = { connectionId: connId, kind: 'table', ref: { type: 'object', object: { kind: 'table', database: 'AnalyticsDb', schema: 'dbo', name: 'Orders' } } }
    handler?.()
    expect(openedTargets).toEqual([[connId, 'AnalyticsDb', 'regressed']])

    // No user DB focused (active doc is on master, Explorer selection is server) -> opens quick pick excluding master & tempdb.
    openedTargets.length = 0
    selectedNode = { connectionId: connId, kind: 'server', ref: { type: 'object', object: { kind: 'server' } } }
    handler?.()
    expect(openedTargets).toEqual([])
    expect(quickPickOpts).toBeDefined()
    const pickItems = quickPickOpts!.items as Array<{ id: string }>
    expect(pickItems.map(i => i.id)).toEqual(['SalesDb'])
    quickPickOpts!.onDidAccept?.(pickItems[0])
    expect(openedTargets).toEqual([[connId, 'SalesDb', 'regressed']])
    // Each opened dashboard took the focus.
    expect(focusActive).toHaveBeenCalledTimes(2)
    disposeContrib.dispose()
  })
})
