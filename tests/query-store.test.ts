// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { createRoot } from 'react-dom/client'
import { act, createElement } from 'react'
import {
  availableQueryStoreMetrics,
  queryStoreLimits,
  queryStoreStateLabel,
  queryStoreStatistics,
  queryStoreViews,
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
  formatQueryStoreMetricValue,
  QueryStoreService,
  type QueryStoreBackendApi
} from '../src/renderer/src/query-store/QueryStoreService'
import { buildQueryStoreChartData } from '../src/renderer/src/query-store/QueryStoreChart'
import QueryStoreDocument from '../src/renderer/src/query-store/QueryStoreDocument'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { resolveBuiltin } from '../src/shared/theme/resolve'

const connId = '11111111-1111-4111-8111-111111111111'
const reqId = '22222222-2222-4222-8222-222222222222'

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
    expect(queryStoreLimits.maxPlanXmlBytes).toBe(16 * 1024 * 1024)
  })

  it('maps Query Store actual_state codes and Object Explorer chips accurately', () => {
    expect(queryStoreStateLabel(0)).toBe('Off')
    expect(queryStoreStateLabel(1)).toBe('Read Only')
    expect(queryStoreStateLabel(2)).toBe('Read Write')
    expect(queryStoreStateLabel(3)).toBe('Error')
    expect(queryStoreStateLabel(undefined)).toBeUndefined()

    expect(queryStoreChips('Read Write')[0]).toMatchObject({ tone: 'success', label: 'Read Write' })
    expect(queryStoreChips('Read Only')[0]).toMatchObject({ tone: 'warning', label: 'Read Only' })
    expect(queryStoreChips('Off')[0]).toMatchObject({ tone: 'neutral', label: 'Off' })
    expect(queryStoreChips('Error')[0]).toMatchObject({ tone: 'critical', label: 'Error' })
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

  it('loads overview, ranked, detail, scripts via ActionService, executes via ActionService, and opens native Plan Comparison', async () => {
    const { service, api, opened, queriesOpened, notices } = createHarness()
    const docId = service.open(connId, 'SalesDb', 'regressed')
    await vi.waitFor(() => {
      const snap = service.getSnapshot().documents[docId]
      expect(snap?.detail?.plans.length).toBe(2)
      expect(snap?.planXml).toContain('ShowPlanXML')
    })

    // Preview script via ActionService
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
      'duration'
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

    expect(host.textContent).toContain('LegacyDb')
    expect(host.textContent).toContain('Read Write')
    expect(host.textContent).toContain('32 MB')
    expect(service.availableMetrics(docId)).not.toContain('waitTime')

    await act(async () => { root.unmount() })
    host.remove()
    service.dispose()
  })
})
