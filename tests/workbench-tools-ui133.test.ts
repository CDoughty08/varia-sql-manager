// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import type { AgentProxyDocumentModel, CredentialDocumentModel } from '../src/shared/actions/agent-proxy'
import type { ActionDescribeResult, ActionExecuteResult } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import { parseDeadlockXml } from '../src/shared/deadlocks/parser'
import type { DeadlocksGetResult, DeadlocksListResult } from '../src/shared/deadlocks/schema'
import type { TableDesignerModel } from '../src/shared/designer/schema'
import type { SsisEnvironmentModel } from '../src/shared/ssis/schema'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import type { SessionRef } from '../src/renderer/src/activity/session-actions'
import { secretClearedOnTabSwitchNote } from '../src/renderer/src/agent/AgentObjectDocumentService'
import CredentialDocument from '../src/renderer/src/agent/CredentialDocument'
import ProxyDocument from '../src/renderer/src/agent/ProxyDocument'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import DeadlockViewer from '../src/renderer/src/deadlocks/DeadlockViewer'
import TableDesigner from '../src/renderer/src/designer/TableDesigner'
import { designerNoticeKey } from '../src/renderer/src/designer/TableDesignerService'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { QueryStoreService } from '../src/renderer/src/query-store/QueryStoreService'
import type { LiveConnection } from '../src/renderer/src/services/connections'
import SsisProperties from '../src/renderer/src/ssis/SsisProperties'
import { documentFixture } from './fixtures/documents'
import { themedWorkbench } from './fixtures/mounted-workbench'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const { canvasSetDataCalls } = vi.hoisted(() => ({ canvasSetDataCalls: [] as unknown[] }))
vi.mock('../src/renderer/src/deadlocks/DeadlockCanvas', () => {
  class MockDeadlockCanvas {
    setData(...args: unknown[]): void { canvasSetDataCalls.push(args) }
    setColors(): void {}
    select(): void {}
    zoom(): void {}
    actualSize(): void {}
    fit(): void {}
    dispose(): void {}
  }
  return {
    DeadlockCanvas: MockDeadlockCanvas,
    deadlockCanvasColors: () => ({}),
    deadlockSystemColors: () => ({})
  }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const settled = async () => { for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve)) }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  canvasSetDataCalls.length = 0
  vi.restoreAllMocks()
})

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

async function mountInWorkbench(element: React.ReactElement, workbench: Workbench): Promise<{
  readonly host: HTMLDivElement
  readonly rerender: (next: React.ReactElement) => Promise<void>
  readonly unmount: () => Promise<void>
}> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  let unmounted = false
  const render = async (node: React.ReactElement) => {
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: node }))
    })
  }
  const unmount = async () => {
    if (unmounted) return
    unmounted = true
    await act(async () => { root.unmount() })
    host.remove()
  }
  cleanups.push(() => {
    if (!unmounted) {
      unmounted = true
      act(() => { root.unmount() })
      host.remove()
    }
  })
  await render(element)
  return { host, rerender: render, unmount }
}

const sampleSession: SessionRef = {
  sessionId: 57,
  loginTime: '2026-11-09T08:00:00.000',
  hostProcessId: 4100,
  login: 'app_orders',
  hostName: 'APP-01',
  openTransactions: 1
}

const sampleDeadlockXmlA = `<deadlock-list>
  <deadlock victim="p1">
    <victim-list><victimProcess id="p1" /></victim-list>
    <process-list>
      <process id="p1" spid="54" loginname="app_orders" clientapp="OrderService" currentdbname="SalesDb">
        <inputbuf>UPDATE dbo.Orders SET Status = 1;</inputbuf>
      </process>
      <process id="p2" spid="61" loginname="svc_batch" clientapp="BatchJob" currentdbname="SalesDb">
        <inputbuf>UPDATE dbo.Inventory SET Qty = 0;</inputbuf>
      </process>
    </process-list>
    <resource-list>
      <keylock dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" mode="X">
        <owner-list><owner id="p2" mode="X" /></owner-list>
        <waiter-list><waiter id="p1" mode="U" /></waiter-list>
      </keylock>
    </resource-list>
  </deadlock>
</deadlock-list>`

const sampleDeadlockXmlB = sampleDeadlockXmlA.replace('spid="54"', 'spid="77"').replace('dbo.Orders', 'dbo.Invoices')

const sampleProxyModel = (patch: Partial<AgentProxyDocumentModel> = {}): AgentProxyDocumentModel => ({
  proxy: undefined,
  platform: 'windows',
  subsystems: [{ id: 3, name: 'CmdExec' }, { id: 12, name: 'PowerShell' }],
  credentials: [{ name: 'ExistingCred', identity: 'CONTOSO\\svc-existing' }],
  credentialsTruncated: false,
  canCreateCredential: true,
  principalChoices: [{ name: 'CONTOSO\\etl', kind: 'login' }],
  references: undefined,
  referencesTruncated: false,
  ...patch
})

const sampleCredentialModel = (patch: Partial<CredentialDocumentModel> = {}): CredentialDocumentModel => ({
  credential: { id: 9, name: 'FileShareWriterCred', identity: 'CONTOSO\\svc-fswriter', created: '2025-03-02T10:20:00', modified: '2026-11-08T16:02:11.123' },
  platform: 'box',
  providers: ['EkmProvider'],
  usedBy: [],
  usedByTruncated: false,
  ...patch
})

const sampleDesignerModel: TableDesignerModel = {
  database: 'SalesDb',
  defaultSchema: 'dbo',
  schemas: ['dbo', 'sales'],
  schemasTruncated: false,
  defaultFilegroup: 'PRIMARY',
  band: 16
}

const sampleEnvModel: SsisEnvironmentModel = {
  view: 'environment',
  id: 1,
  folder: 'ETL',
  name: 'Prod',
  description: 'Production environment',
  createdBy: 'CONTOSO\\etl',
  created: '2026-01-01T00:00:00+00:00',
  truncated: false,
  variables: [
    { name: 'BatchSize', type: 'Int32', sensitive: false, value: '100', description: 'Rows per batch' },
    { name: 'ApiSecret', type: 'String', sensitive: true, value: undefined, description: 'Secret token' }
  ]
}

const sampleJobModel = (patch: Partial<AgentJobDocumentModel> = {}): AgentJobDocumentModel => ({
  job: {
    jobId: '00000000-0000-0000-0000-000000000001',
    name: 'ETL – Load warehouse',
    enabled: true,
    description: 'Template',
    owner: 'sa',
    category: '[Uncategorized (Local)]',
    startStepId: 1,
    emailLevel: 0,
    emailOperator: '',
    pageLevel: 0,
    pageOperator: '',
    netSendLevel: 0,
    netSendOperator: '',
    eventLogLevel: 2,
    deleteLevel: 0,
    created: '2026-01-01T00:00:00',
    modified: '2026-01-01T00:00:00',
    version: 1
  },
  login: 'sa',
  sysadmin: true,
  platform: 'windows',
  steps: [{
    id: 1,
    name: 'Run',
    subsystem: 'TSQL',
    command: 'SELECT 1',
    databaseName: 'master',
    onSuccessAction: 1,
    onFailAction: 2
  }],
  schedules: [],
  alerts: [],
  alertsEditable: false,
  mail: { checked: false, sysadmin: true },
  databases: ['master', 'SalesDb'],
  categories: ['[Uncategorized (Local)]'],
  operators: [],
  proxies: [],
  jobs: ['ETL – Load warehouse', 'Nightly_1', 'Nightly_2'],
  jobIds: ['00000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'],
  ...patch
})

function connectWithTarget(
  fixture: ReturnType<typeof workbenchFixture>,
  handleId: string,
  generation: number,
  targetId: string
): void {
  const opts = { provider: 'sqlserver' as const, server: 'c1.example', authentication: 'sql' as const, username: 'sa', database: 'master', encrypt: 'mandatory' as const, trustServerCertificate: true }
  const attempt = fixture.connections.beginConnect(opts, generation, targetId)!
  fixture.connections.accept(
    { ...connectionInfo(handleId, generation), server: opts.server, login: 'sa' },
    opts,
    targetId,
    { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } },
    attempt
  )
  fixture.targets.rememberConnection(handleId, targetId)
  fixture.targets.attachTarget(targetId, handleId, true)
}

describe('#1756 (UI-528): ActivityMonitorService offline retry and disconnect cleanup', () => {
  it('guards retry(id) while offline so the handle is kept, recreates missing handles on reconnect, and never renders ActivityMonitor blank', async () => {
    const { fixture, workbench } = themedWorkbench()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const targetId = '11111111-1111-4111-8111-111111111111'
    const h1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const h2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    connectWithTarget(fixture, h1, 1, targetId)
    const id = fixture.activity.open(h1)
    const initialHandle = fixture.activity.handle(id)!
    const view = await mountInWorkbench(createElement(ActivityMonitor, { documentId: id }), workbench)

    expect(view.host.querySelector('[data-activity-monitor]')).not.toBeNull()

    // Go offline and invoke retry(id): must NOT dispose or delete the handle.
    await act(async () => {
      fixture.connections.markLostBefore(2)
      fixture.activity.retry(id)
    })
    expect(fixture.activity.handle(id)).toBe(initialHandle)
    expect(fixture.liveViews.last.disposed).toBe(false)
    expect(fixture.activity.get(id)?.generation).toBe(0)
    expect(view.host.querySelector('[data-activity-monitor]')).not.toBeNull()

    // Even if a handle is somehow absent when mounting, ActivityMonitor renders a recoverable offline frame (not null)
    // and reconnecting the target recreates the handle automatically.
    await view.unmount()
    ;(fixture.activity as unknown as { handles: Map<string, unknown> }).handles.delete(id)
    const offlineView = await mountInWorkbench(createElement(ActivityMonitor, { documentId: id }), workbench)
    expect(offlineView.host.querySelector('[data-activity-monitor]')).not.toBeNull()
    expect(offlineView.host.textContent).toContain('Reconnect')

    await act(async () => {
      connectWithTarget(fixture, h2, 2, targetId)
    })
    expect(fixture.activity.handle(id)).toBeDefined()
    expect(fixture.activity.get(id)?.generation).toBe(1)
  })

  it('cancels in-flight detailsRequests and clears state.kill (both running and confirm) on disconnect', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.activity.open('c1')

    const pendingDetails = deferred<ApiResult<never>>()
    fixture.api.activityDetails.mockReturnValueOnce(pendingDetails.promise)
    fixture.activity.openDetails(id, sampleSession)
    const detailsRequestId = fixture.api.activityDetails.mock.calls[0][0].requestId

    const pendingKill = deferred<ApiResult<never>>()
    fixture.api.activityKill.mockReturnValueOnce(pendingKill.promise)
    fixture.activity.askKill(id, sampleSession)
    const killPromise = fixture.activity.confirmKill(id)
    expect(fixture.activity.get(id)?.details?.status).toBe('loading')
    expect(fixture.activity.get(id)?.kill?.phase).toBe('running')

    fixture.connections.markLostBefore(2)

    expect(fixture.api.cancelActivity).toHaveBeenCalledWith([detailsRequestId])
    expect(fixture.activity.get(id)?.details?.status).toBe('failed')
    expect(fixture.activity.get(id)?.kill).toBeUndefined()

    // Confirm phase also clears on disconnect.
    fixture.connect(connectionInfo('c2', 2))
    const id2 = fixture.activity.open('c2')
    fixture.activity.askKill(id2, sampleSession)
    expect(fixture.activity.get(id2)?.kill?.phase).toBe('confirm')
    fixture.connections.markLostBefore(3)
    expect(fixture.activity.get(id2)?.kill).toBeUndefined()

    pendingKill.resolve({ ok: false, error: 'Connection lost.' })
    await killPromise
  })
})

describe('#1757 (UI-529): QueryStoreService and DeadlockService rejection recovery and lifecycle tracking', () => {
  it('resets QueryStoreService loading flags on IPC rejection and tracks conn.lifecycle.state in syncConnections', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    // Initial open overview rejects: loadingOverview must clear and overviewError must be retryable.
    fixture.api.queryStoreQuery.mockRejectedValueOnce(new Error('IPC channel closed'))
    const docId = fixture.queryStore.open('c1', 'SalesDb', 'regressed')
    await settled()

    let state = fixture.queryStore.getSnapshot().documents[docId]
    expect(state.loadingOverview).toBe(false)
    expect(state.overviewError).toMatchObject({ message: 'IPC channel closed', retryable: true })

    // Next refresh succeeds overview, then ranked rejects: loadingRanked clears cleanly.
    const overviewOk = {
      ok: true as const,
      value: {
        database: 'SalesDb',
        operation: 'overview' as const,
        elapsedMs: 1,
        options: { actualState: 2, actualStateDesc: 'READ_WRITE', desiredState: 2, desiredStateDesc: 'READ_WRITE', readonlyReason: 0, currentStorageSizeMb: 10, maxStorageSizeMb: 100, flushIntervalSeconds: 900, intervalLengthMinutes: 60, staleQueryThresholdDays: 30, queryCaptureMode: 'AUTO', queryCaptureModeDesc: 'AUTO', sizeBasedCleanupMode: 'AUTO', sizeBasedCleanupModeDesc: 'AUTO', maxPlansPerQuery: 200 },
        capabilities: { supportsWaitStats: true, canRead: true, canWrite: true },
        summary: { totalQueries: 5, totalPlans: 8, forcedPlans: 0, failedForcedPlans: 0 }
      }
    }
    fixture.api.queryStoreQuery
      .mockResolvedValueOnce(overviewOk)
      .mockRejectedValueOnce(new Error('Ranked IPC crash'))
    await fixture.queryStore.refresh(docId)
    state = fixture.queryStore.getSnapshot().documents[docId]
    expect(state.loadingOverview).toBe(false)
    expect(state.loadingRanked).toBe(false)
    expect(state.rankedError).toMatchObject({ message: 'Ranked IPC crash', retryable: true })

    // loadDetail, loadPlanXml, executePlanAction rejections all reset loading/executing flags.
    fixture.api.queryStoreQuery.mockRejectedValueOnce(new Error('Detail IPC crash'))
    await fixture.queryStore.loadDetail(docId, 42)
    expect(fixture.queryStore.getSnapshot().documents[docId].loadingDetail).toBe(false)
    expect(fixture.queryStore.getSnapshot().documents[docId].detailError?.message).toBe('Detail IPC crash')

    fixture.api.queryStoreQuery.mockRejectedValueOnce(new Error('Plan XML IPC crash'))
    await fixture.queryStore.loadPlanXml(docId, 42, 101)
    expect(fixture.queryStore.getSnapshot().documents[docId].loadingPlanXml).toBe(false)
    expect(fixture.queryStore.getSnapshot().documents[docId].planXmlError?.message).toBe('Plan XML IPC crash')

    fixture.api.executeObjectAction.mockRejectedValueOnce(new Error('Execute IPC crash'))
    expect(await fixture.queryStore.executePlanAction(docId, 'queryStoreForcePlan', 42, 101)).toBe(false)
    expect(fixture.queryStore.getSnapshot().documents[docId].executingAction).toBe(false)

    // Lifecycle transition to non-'connected' marks dashboard disconnected even while conn.lost is undefined.
    const standaloneDocs = documentFixture()
    const baseConn: LiveConnection = {
      ...connectionInfo('c1'),
      options: { provider: 'sqlserver', server: 'c1.example', authentication: 'sql', username: 'sa', database: 'master', encrypt: 'mandatory', trustServerCertificate: true },
      lifecycle: { state: 'connected', handle: { id: 'c1', generation: 1 } }
    }
    let liveList: LiveConnection[] = [baseConn]
    const listeners = new Set<() => void>()
    const lifecycleConnections = {
      getSnapshot: () => liveList,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
    }
    const qsApi = {
      queryStoreQuery: vi.fn().mockResolvedValue(overviewOk),
      cancelQueryStore: vi.fn().mockResolvedValue({ ok: true, value: { cancelled: 0 } }),
      scriptObjectAction: vi.fn(),
      executeObjectAction: vi.fn()
    }
    const qs = new QueryStoreService({
      api: qsApi,
      documents: standaloneDocs.documents,
      connections: lifecycleConnections as never,
      notifications: fixture.notifications,
      targetIdOf: () => 't-c1'
    })
    cleanups.push(() => qs.dispose())

    const lcDocId = qs.open('c1', 'SalesDb', 'overview')
    await settled()
    expect(qs.getSnapshot().documents[lcDocId].disconnected).toBe(false)

    liveList = [{
      ...baseConn,
      lifecycle: { state: 'disconnecting', handle: { id: 'c1', generation: 1 }, attemptId: 'att-1' }
    }]
    listeners.forEach(fn => fn())
    expect(qs.getSnapshot().documents[lcDocId].disconnected).toBe(true)

    liveList = [baseConn]
    listeners.forEach(fn => fn())
    await settled()
    expect(qs.getSnapshot().documents[lcDocId].disconnected).toBe(false)
  })

  it('recovers DeadlockService loading and inFlight flags cleanly after deadlocksList and deadlocksGet rejections', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    fixture.api.deadlocksList.mockRejectedValueOnce(new Error('Backend restarted'))
    const tabId = fixture.deadlocks.open('c1')
    await settled()

    expect(fixture.deadlocks.get(tabId)?.loading).toBe(false)
    expect(fixture.deadlocks.get(tabId)?.error).toBe('Backend restarted')

    // Subsequent refresh succeeds, then deadlocksGet rejects: detail.loading resets to false with error.
    const listOk: DeadlocksListResult = {
      state: 'ok',
      sourceUsed: 'ring_buffer',
      ringBufferTruncated: false,
      truncated: false,
      elapsedMs: 2,
      entries: [{
        id: 'dl-1',
        timestampUtc: '2026-12-13T10:15:01.000Z',
        source: 'ring_buffer',
        victimSpid: 54,
        processCount: 2,
        resourceCount: 1,
        summary: 'SPID 54 (victim) vs SPID 61'
      }]
    }
    fixture.api.deadlocksList.mockResolvedValueOnce({ ok: true, value: listOk })
    fixture.api.deadlocksGet.mockRejectedValueOnce(new Error('Get IPC failed'))
    await fixture.deadlocks.refresh(tabId)
    await settled()

    expect(fixture.deadlocks.get(tabId)?.loading).toBe(false)
    expect(fixture.deadlocks.get(tabId)?.detail).toEqual({
      deadlockId: 'dl-1',
      loading: false,
      error: 'Get IPC failed'
    })

    // Selecting again recovers cleanly.
    const getOk: DeadlocksGetResult = {
      state: 'present',
      deadlockId: 'dl-1',
      timestampUtc: '2026-12-13T10:15:01.000Z',
      source: 'ring_buffer',
      xml: sampleDeadlockXmlA,
      xmlBytes: sampleDeadlockXmlA.length * 2,
      elapsedMs: 1
    }
    fixture.api.deadlocksGet.mockResolvedValueOnce({ ok: true, value: getOk })
    await fixture.deadlocks.select(tabId, 'dl-1')
    expect(fixture.deadlocks.get(tabId)?.detail?.loading).toBe(false)
    expect(fixture.deadlocks.get(tabId)?.detail?.result?.state).toBe('present')
  })
})

describe('#1758 (UI-530): SsisEnvironmentEditor draft persistence and Script Drawer unmount cleanup', () => {
  it('persists non-secret Add Variable and Clone Environment drafts across tab switches while keeping secrets local and clearing script preview on unmount', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c1'), authentication: { method: 'integrated', principal: { provider: 'sqlserver', authentication: 'integrated' } } } as never)
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: sampleEnvModel, elapsedMs: 1 } })

    const node: ExplorerMenuNode = {
      id: 1,
      lost: false,
      kind: 'ssisEnvironment',
      connectionId: 'c1',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'ETL', name: 'Prod' } }
    } as unknown as ExplorerMenuNode
    const docId = fixture.ssisProperties.open(node)
    await settled()

    const mounted = await mountInWorkbench(createElement(SsisProperties, { documentId: docId }), fixture as unknown as Workbench)

    // Open Add variable and type a non-secret draft.
    const addBtn = [...mounted.host.querySelectorAll('button')].find(btn => btn.textContent?.includes('Add variable'))!
    await act(async () => { addBtn.click() })
    const nameInput = mounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-name"]`)!
    const valueInput = mounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-value"]`)!
    const descInput = mounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-desc"]`)!
    await act(async () => {
      setInputValue(nameInput, 'UnsavedEnvVar_XYZ')
      setInputValue(valueInput, 'hello')
      setInputValue(descInput, 'Survives tab switch')
    })

    // Live script preview is populated while mounted.
    expect(fixture.ssisProperties.get(docId)?.catalogEditor?.scriptAction).toMatchObject({
      verb: 'createEnvironmentVariable',
      variableName: 'UnsavedEnvVar_XYZ',
      value: 'hello'
    })

    // Unmount (simulates EditorArea hiding the tab on tab switch): Script Drawer preview MUST clear!
    await mounted.unmount()
    expect(fixture.ssisProperties.get(docId)?.catalogEditor?.scriptAction).toBeUndefined()

    // Remount (switching back to Environment Properties): draft and form remain intact and preview returns.
    const remounted = await mountInWorkbench(createElement(SsisProperties, { documentId: docId }), fixture as unknown as Workbench)
    expect(remounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-name"]`)?.value).toBe('UnsavedEnvVar_XYZ')
    expect(remounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-value"]`)?.value).toBe('hello')
    expect(remounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-desc"]`)?.value).toBe('Survives tab switch')
    expect(fixture.ssisProperties.get(docId)?.catalogEditor?.scriptAction).toMatchObject({
      verb: 'createEnvironmentVariable',
      variableName: 'UnsavedEnvVar_XYZ'
    })

    // Sensitive variable value MUST NOT persist anywhere in SsisPropertiesService snapshot or survive unmount.
    const sensitiveCheckbox = remounted.host.querySelector<HTMLInputElement>('form[aria-label="Add environment variable"] input[type="checkbox"]')!
    await act(async () => { sensitiveCheckbox.click() })
    await act(async () => {
      setInputValue(remounted.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-value"]`)!, 'TopSecretValue!')
    })
    expect(JSON.stringify(fixture.ssisProperties.getSnapshot())).not.toContain('TopSecretValue!')
    expect(fixture.ssisProperties.scriptText(docId)).toContain('<sensitive value>')
    await remounted.unmount()

    const remountedSecret = await mountInWorkbench(createElement(SsisProperties, { documentId: docId }), fixture as unknown as Workbench)
    expect(remountedSecret.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-name"]`)?.value).toBe('UnsavedEnvVar_XYZ')
    expect(remountedSecret.host.querySelector<HTMLInputElement>(`input[id="${docId}-var-value"]`)?.value).toBe('')

    // Clone Environment non-secret draft persists across tab switch; sensitive clone value stays local.
    const cloneBtn = [...remountedSecret.host.querySelectorAll('button')].find(btn => btn.textContent?.includes('Clone environment'))!
    await act(async () => { cloneBtn.click() })
    await act(async () => {
      setInputValue(remountedSecret.host.querySelector<HTMLInputElement>(`input[id="${docId}-clone-name"]`)!, 'Prod_Staging')
      setInputValue(remountedSecret.host.querySelector<HTMLInputElement>('input[aria-label="Sensitive value for ApiSecret"]')!, 'CloneSecret!')
    })
    expect(JSON.stringify(fixture.ssisProperties.getSnapshot())).not.toContain('CloneSecret!')
    await remountedSecret.unmount()
    expect(fixture.ssisProperties.get(docId)?.catalogEditor?.scriptAction).toBeUndefined()

    const remountedClone = await mountInWorkbench(createElement(SsisProperties, { documentId: docId }), fixture as unknown as Workbench)
    expect(remountedClone.host.querySelector<HTMLInputElement>(`input[id="${docId}-clone-name"]`)?.value).toBe('Prod_Staging')
    expect(remountedClone.host.querySelector<HTMLInputElement>('input[aria-label="Sensitive value for ApiSecret"]')?.value).toBe('')
  })
})

describe('#1766 (UI-538 Owner Decision Option A): SQL Agent Proxy and Credential clear unsaved password on tab switch', () => {
  const secret = 'Sup3rS3cret!Pass'
  const newSecret = 'Fr3shP@ssword#2'

  it('clears Proxy inline New credential password & confirmation on tab switch, blocks Create, preserves unrelated edits, and shows inline note on return', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { agentProxyDocument: sampleProxyModel(), elapsedMs: 1 } as ActionDescribeResult })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Save' }], messages: [], elapsedMs: 1 } as ActionExecuteResult })

    const queryDoc = fixture.documents.newQuery('SELECT 1', 'SQLQuery1.sql', 'c1', 'master', false)
    const proxyId = fixture.proxyDocuments.newProxy('c1', 'CmdExec')
    await settled()

    const mounted = await mountInWorkbench(createElement(ProxyDocument, { documentId: proxyId }), fixture as unknown as Workbench)

    await act(async () => {
      fixture.proxyDocuments.updateDraft(proxyId, { name: 'MyNewProxy', description: 'Keep this description' })
      fixture.proxyDocuments.setCredentialMode(proxyId, 'new')
      fixture.proxyDocuments.updateDraft(proxyId, { newCredentialName: 'MyNewCred', newCredentialIdentity: 'CONTOSO\\svc-new' })
      fixture.proxyDocuments.setSecret(proxyId, 'secret', secret)
      fixture.proxyDocuments.setSecret(proxyId, 'confirm', secret)
    })
    expect(fixture.proxyDocuments.holdsSecrets).toBe(true)
    expect(fixture.proxyDocuments.canSave(proxyId)).toBe(true)
    const epochBefore = fixture.proxyDocuments.get(proxyId)!.secretEpoch

    // Switch away to SQLQuery1.sql and unmount ProxyDocument (mirrors EditorArea returning null).
    await act(async () => { fixture.documents.activate(queryDoc.id) })
    await mounted.unmount()

    expect(fixture.proxyDocuments.holdsSecrets).toBe(false)
    expect(fixture.proxyDocuments.get(proxyId)?.secrets.secret).toBe('empty')
    expect(fixture.proxyDocuments.get(proxyId)?.secretEpoch).toBeGreaterThan(epochBefore)
    expect(fixture.proxyDocuments.get(proxyId)?.secretClearedOnSwitch).toBe(true)
    // Unrelated edits are preserved verbatim.
    expect(fixture.proxyDocuments.get(proxyId)?.draft).toMatchObject({
      name: 'MyNewProxy',
      description: 'Keep this description',
      credentialMode: 'new',
      newCredentialName: 'MyNewCred',
      newCredentialIdentity: 'CONTOSO\\svc-new'
    })
    // Create / Save must NEVER submit the cleared password.
    expect(fixture.proxyDocuments.canSave(proxyId)).toBe(false)
    expect(await fixture.proxyDocuments.save(proxyId)).toBe(false)
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()

    // Switch back and remount ProxyDocument: inputs are blank and inline note is visible.
    fixture.documents.activate(proxyId)
    const returned = await mountInWorkbench(createElement(ProxyDocument, { documentId: proxyId }), fixture as unknown as Workbench)

    const pwdInput = returned.host.querySelector<HTMLInputElement>(`#agent-proxy-${proxyId}-new-credential-secret`)!
    const confirmInput = returned.host.querySelector<HTMLInputElement>(`#agent-proxy-${proxyId}-new-credential-confirm`)!
    expect(pwdInput.value).toBe('')
    expect(confirmInput.value).toBe('')
    const noteEl = returned.host.querySelector(`#agent-proxy-${proxyId}-new-credential-secret-note`)
    expect(noteEl?.textContent).toContain(secretClearedOnTabSwitchNote)
    expect(pwdInput.getAttribute('aria-describedby')).toContain(`agent-proxy-${proxyId}-new-credential-secret-note`)

    // Re-entering a fresh password clears the inline note and submits ONLY the new password.
    await act(async () => {
      setInputValue(pwdInput, newSecret)
      setInputValue(confirmInput, newSecret)
    })
    expect(fixture.proxyDocuments.get(proxyId)?.secretClearedOnSwitch).toBeUndefined()
    expect(returned.host.querySelector(`#agent-proxy-${proxyId}-new-credential-secret-note`)).toBeNull()
    expect(fixture.proxyDocuments.canSave(proxyId)).toBe(true)
    let saved = false
    await act(async () => { saved = await fixture.proxyDocuments.save(proxyId) })
    expect(saved).toBe(true)
    expect(fixture.api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      secrets: { secret: newSecret }
    }))
  })

  it('clears Credential password & confirmation on tab switch, shows inline note on return, and stays quiet when no password was typed', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { credentialDocument: sampleCredentialModel(), elapsedMs: 1 } as ActionDescribeResult })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Save' }], messages: [], elapsedMs: 1 } as ActionExecuteResult })

    const queryDoc = fixture.documents.newQuery('SELECT 1', 'SQLQuery1.sql', 'c1', 'master', false)
    const credId = fixture.credentialDocuments.openCredential('c1', 'FileShareWriterCred')
    await settled()

    // Switch away BEFORE typing any password: no inline note should appear.
    fixture.credentialDocuments.setChange(credId, true)
    fixture.credentialDocuments.updateDraft(credId, { identity: 'CONTOSO\\svc-updated' })
    fixture.documents.activate(queryDoc.id)
    expect(fixture.credentialDocuments.get(credId)?.secretClearedOnSwitch).toBeUndefined()
    expect(fixture.credentialDocuments.get(credId)?.draft).toMatchObject({ change: true, identity: 'CONTOSO\\svc-updated' })

    // Switch back, type password & confirmation, then switch away again.
    fixture.documents.activate(credId)
    const mounted = await mountInWorkbench(createElement(CredentialDocument, { documentId: credId }), fixture as unknown as Workbench)
    await act(async () => {
      fixture.credentialDocuments.setSecret(credId, 'secret', secret)
      fixture.credentialDocuments.setSecret(credId, 'confirm', secret)
    })
    expect(fixture.credentialDocuments.canSave(credId)).toBe(true)

    await act(async () => { fixture.documents.activate(queryDoc.id) })
    await mounted.unmount()

    expect(fixture.credentialDocuments.holdsSecrets).toBe(false)
    expect(fixture.credentialDocuments.canSave(credId)).toBe(false)
    expect(fixture.credentialDocuments.get(credId)?.secretClearedOnSwitch).toBe(true)
    expect(fixture.credentialDocuments.get(credId)?.draft).toMatchObject({ change: true, identity: 'CONTOSO\\svc-updated' })
    expect(await fixture.credentialDocuments.save(credId)).toBe(false)
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()

    // Return: inline note is shown under Password and disappears once user types a new password.
    fixture.documents.activate(credId)
    const returned = await mountInWorkbench(createElement(CredentialDocument, { documentId: credId }), fixture as unknown as Workbench)
    expect(returned.host.querySelector(`#credential-${credId}-secret-note`)?.textContent).toContain(secretClearedOnTabSwitchNote)

    // Also verify confirm-only typed before unmount triggers clearing & note without needing activeId change (e.g. split hide).
    await act(async () => {
      setInputValue(returned.host.querySelector<HTMLInputElement>(`#credential-${credId}-confirm`)!, 'only-confirm')
    })
    expect(fixture.credentialDocuments.get(credId)?.secretClearedOnSwitch).toBeUndefined()
    await returned.unmount()
    expect(fixture.credentialDocuments.holdsSecrets).toBe(false)
    expect(fixture.credentialDocuments.get(credId)?.secretClearedOnSwitch).toBe(true)
  })
})

describe('#1784 (UI-556): TableDesigner split persistence, answerScript try/catch, and restored refresh retry', () => {
  const tablesNode: ExplorerMenuNode = {
    id: 10,
    lost: false,
    kind: 'folder',
    folder: 'tables',
    connectionId: 'c1',
    label: 'Tables',
    ref: { type: 'folder', owner: { kind: 'database', name: 'SalesDb' }, folder: 'tables' }
  } as unknown as ExplorerMenuNode

  it('persists Column Properties split ratio across tab switches and catches saveCopy failures in answerScript', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    fixture.api.describeObject.mockResolvedValue({ ok: true, value: { tableDesigner: sampleDesignerModel, elapsedMs: 1 } as ActionDescribeResult })
    fixture.api.scriptObjectAction.mockResolvedValue({ ok: true, value: { text: 'CREATE TABLE dbo.Table_1 (Id int NOT NULL);', database: 'SalesDb', warnings: [] } })

    const id = fixture.designers.open(tablesNode)
    await settled()
    fixture.designers.setCell(id, 0, 'name', 'Id')
    fixture.designers.setCell(id, 0, 'type', 'int')

    const mounted = await mountInWorkbench(createElement(TableDesigner, { documentId: id }), fixture as unknown as Workbench)
    const sep = mounted.host.querySelector<HTMLDivElement>('[role="separator"]')!
    expect(sep.getAttribute('aria-valuenow')).toBe('55')

    // Resize splitter via keyboard -> persisted in TableDesignerService across unmount/remount.
    await act(async () => {
      sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    expect(fixture.designers.get(id)?.split).toBeCloseTo(0.45, 5)
    await mounted.unmount()

    const remounted = await mountInWorkbench(createElement(TableDesigner, { documentId: id }), fixture as unknown as Workbench)
    expect(remounted.host.querySelector<HTMLDivElement>('[role="separator"]')?.getAttribute('aria-valuenow')).toBe('45')

    // answerScript catches saveCopy rejection and surfaces error instead of throwing unhandled rejection.
    vi.spyOn(fixture.files, 'saveCopy').mockRejectedValueOnce(new Error('Disk full'))
    await act(async () => { await fixture.designers.generateScript(id) })
    expect(fixture.designers.get(id)?.prompt?.kind).toBe('script')
    await act(async () => { await expect(fixture.designers.answerScript(id, true)).resolves.toBeUndefined() })
    expect(fixture.designers.get(id)?.prompt).toBeUndefined()
    expect(fixture.designers.get(id)?.error).toBe('Disk full')
  })

  it('clears rereadOn and offers Retry when refreshRestoredModel fails or disconnects', async () => {
    const targetId = '22222222-2222-4222-8222-222222222222'
    const h1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const f1 = workbenchFixture()
    cleanups.push(() => f1.dispose())
    f1.api.push(readyBackend())
    connectWithTarget(f1, h1, 1, targetId)
    f1.api.describeObject.mockResolvedValue({ ok: true, value: { tableDesigner: sampleDesignerModel, elapsedMs: 1 } as ActionDescribeResult })
    const doc1 = f1.designers.open({ ...tablesNode, connectionId: h1 } as unknown as ExplorerMenuNode)
    await settled()
    f1.designers.setCell(doc1, 0, 'name', 'Id')
    f1.designers.setCell(doc1, 0, 'type', 'int')
    const keptState = f1.designers.keep(doc1)!
    expect(keptState).toBeTruthy()

    // Reopen in a fresh workbench where the first restored refresh fails transiently.
    const f2 = workbenchFixture()
    cleanups.push(() => f2.dispose())
    f2.api.push(readyBackend())
    const restoredDoc = f2.designers.reopenKept({ name: 'Table_1', state: keptState, targetId })
    expect(f2.designers.get(restoredDoc.id)?.restored).toBe(true)

    f2.api.describeObject.mockResolvedValueOnce({ ok: false, error: 'Transient timeout', code: 'TIMEOUT' })
    connectWithTarget(f2, h1, 1, targetId)
    await settled()

    expect(f2.designers.get(restoredDoc.id)?.restored).toBe(true)
    expect(f2.designers.get(restoredDoc.id)?.restoreFailed).toBe(true)
    expect(f2.designers.get(restoredDoc.id)?.error).toBe('Transient timeout')
    const toast = f2.notifications.getSnapshot().visible.find(item => item.key === designerNoticeKey(restoredDoc.id))
    expect(toast?.actions?.map(a => a.label)).toEqual(['Retry'])

    // Restored chip popover also exposes Retry.
    const mounted = await mountInWorkbench(createElement(TableDesigner, { documentId: restoredDoc.id }), f2 as unknown as Workbench)
    const chip = mounted.host.querySelector<HTMLButtonElement>('.table-designer-chip')!
    await act(async () => { chip.click() })
    const retryBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Retry')
    expect(retryBtn).toBeDefined()

    // Clicking Retry succeeds and clears restored + restoreFailed.
    f2.api.describeObject.mockResolvedValueOnce({ ok: true, value: { tableDesigner: sampleDesignerModel, elapsedMs: 1 } as ActionDescribeResult })
    await act(async () => { retryBtn!.click(); await settled() })
    expect(f2.designers.get(restoredDoc.id)?.restored).toBeUndefined()
    expect(f2.designers.get(restoredDoc.id)?.restoreFailed).toBeUndefined()

    // Also verify disconnect mid-refresh clears rereadOn so reconnecting retries automatically,
    // and settling the stale Run #1 promise never deletes Run #2's active rereadOn entry.
    const f3 = workbenchFixture()
    cleanups.push(() => f3.dispose())
    f3.api.push(readyBackend())
    const restoredDoc3 = f3.designers.reopenKept({ name: 'Table_1', state: keptState, targetId })
    const run1 = deferred<ApiResult<ActionDescribeResult>>()
    const run2 = deferred<ApiResult<ActionDescribeResult>>()
    f3.api.describeObject
      .mockReturnValueOnce(run1.promise)
      .mockReturnValueOnce(run2.promise)
    connectWithTarget(f3, h1, 1, targetId)
    expect(f3.api.describeObject).toHaveBeenCalledTimes(1)

    // Disconnect while Run #1 is in flight, then reconnect BEFORE Run #1 settles (Run #2 starts).
    f3.connections.markLostBefore(2)
    connectWithTarget(f3, h1, 2, targetId)
    expect(f3.api.describeObject).toHaveBeenCalledTimes(2)

    // Now settle stale Run #1 on the same connectionId h1: must NOT clear Run #2's rereadOn token.
    run1.resolve({ ok: false, error: 'Canceled.', code: 'CANCELLED' })
    await settled()
    // An unrelated document notification must NOT start a duplicate 3rd refresh while Run #2 is active.
    f3.documents.newQuery('SELECT 1', 'Other.sql', h1, 'master', false)
    expect(f3.api.describeObject).toHaveBeenCalledTimes(2)

    run2.resolve({ ok: true, value: { tableDesigner: sampleDesignerModel, elapsedMs: 1 } as ActionDescribeResult })
    await settled()
    expect(f3.designers.get(restoredDoc3.id)?.restored).toBeUndefined()
  })
})

describe('#1785 (UI-557): JobDocumentService.enableSeveralCreated cancellation and Deadlock zoom preservation', () => {
  async function openCreatedSeveral(targetId = '33333333-3333-4333-8333-333333333333', h1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1') {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    connectWithTarget(fixture, h1, 1, targetId)
    let created = false
    fixture.api.describeObject.mockImplementation(async params => ({
      ok: true,
      value: {
        agentJobDocument: params.target.kind === 'agent'
          ? {
              ...sampleJobModel({
                jobs: created ? ['ETL – Load warehouse', 'Nightly_1', 'Nightly_2'] : ['ETL – Load warehouse'],
                jobIds: created
                  ? ['00000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222']
                  : ['00000000-0000-0000-0000-000000000001']
              }),
              job: undefined,
              steps: [],
              schedules: [],
              alerts: undefined
            }
          : sampleJobModel(),
        elapsedMs: 1
      } as ActionDescribeResult
    }))
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [{ status: 'done', title: 'Create' }], messages: [], elapsedMs: 1 } as ActionExecuteResult })

    const id = fixture.jobDocuments.createLike(h1, 'ETL – Load warehouse')
    await settled()
    fixture.jobDocuments.createSeveral(id)
    fixture.jobDocuments.pasteSeveral(id, 'Nightly_1\nNightly_2\n')
    fixture.jobDocuments.reviewSeveral(id)
    await fixture.jobDocuments.createSeveralJobs(id)
    created = true
    fixture.api.executeObjectAction.mockClear()
    fixture.api.cancelObjectActions.mockClear()
    return { fixture, id, targetId, h1 }
  }

  it('cancels in-flight enableSeveralCreated RPCs on close without throwing TypeError or firing more RPCs', async () => {
    const { fixture, id } = await openCreatedSeveral()
    const firstEnable = deferred<ApiResult<ActionExecuteResult>>()
    fixture.api.executeObjectAction.mockReturnValueOnce(firstEnable.promise)

    const running = fixture.jobDocuments.enableSeveralCreated(id)
    await settled()
    expect(fixture.api.executeObjectAction).toHaveBeenCalledTimes(1)
    const requestId = fixture.api.executeObjectAction.mock.calls[0][0].requestId

    // Close the tab while the first enable RPC is in flight.
    await fixture.documents.close(id)
    expect(fixture.api.cancelObjectActions).toHaveBeenCalledWith([requestId])

    // Resolving the old RPC must not throw or trigger the second row's RPC.
    firstEnable.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Enable' }], messages: [], elapsedMs: 1 } })
    await expect(running).resolves.toBeUndefined()
    expect(fixture.api.executeObjectAction).toHaveBeenCalledTimes(1)
  })

  it('cancels in-flight enableSeveralCreated RPCs on disconnect, clears enabling, and never lets a stale finally clear a newer run', async () => {
    const { fixture, id, targetId } = await openCreatedSeveral()
    const h2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const run1Enable = deferred<ApiResult<ActionExecuteResult>>()
    const run2Enable1 = deferred<ApiResult<ActionExecuteResult>>()
    fixture.api.executeObjectAction
      .mockReturnValueOnce(run1Enable.promise)
      .mockReturnValueOnce(run2Enable1.promise)

    const run1 = fixture.jobDocuments.enableSeveralCreated(id)
    await settled()
    const requestId = fixture.api.executeObjectAction.mock.calls[0][0].requestId

    // Disconnect while Run #1 is in flight -> cancels Run #1 and clears enabling immediately.
    fixture.connections.markLostBefore(2)
    expect(fixture.api.cancelObjectActions).toHaveBeenCalledWith([requestId])
    expect(fixture.jobDocuments.get(id)?.several?.enabling).toBeUndefined()

    // Reconnect and start Run #2 BEFORE stale Run #1 RPC settles.
    connectWithTarget(fixture, h2, 2, targetId)
    const run2 = fixture.jobDocuments.enableSeveralCreated(id)
    await settled()
    expect(fixture.jobDocuments.get(id)?.several?.enabling).toBe(true)
    expect(fixture.api.executeObjectAction).toHaveBeenCalledTimes(2)

    // Settle stale Run #1 RPC: its finally MUST NOT clear Run #2's enabling flag!
    run1Enable.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Enable' }], messages: [], elapsedMs: 1 } })
    await expect(run1).resolves.toBeUndefined()
    expect(fixture.jobDocuments.get(id)?.several?.enabling).toBe(true)

    // Complete Run #2 cleanly.
    run2Enable1.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Enable' }], messages: [], elapsedMs: 1 } })
    await expect(run2).resolves.toBeUndefined()
    expect(fixture.jobDocuments.get(id)?.several?.enabling).toBeUndefined()
    expect(fixture.api.executeObjectAction).toHaveBeenCalledTimes(3)
  })

  it('preserves DeadlockService detail.result reference on refresh when selected deadlock is unchanged and skips DeadlockCanvas.setData on identical graph', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))

    const listResult: DeadlocksListResult = {
      state: 'ok',
      sourceUsed: 'ring_buffer',
      ringBufferTruncated: false,
      truncated: false,
      elapsedMs: 1,
      entries: [{
        id: 'dl-same',
        timestampUtc: '2026-12-13T10:15:01.000Z',
        source: 'ring_buffer',
        victimSpid: 54,
        processCount: 2,
        resourceCount: 1,
        summary: 'SPID 54 (victim) vs SPID 61'
      }]
    }
    const getResult: DeadlocksGetResult = {
      state: 'present',
      deadlockId: 'dl-same',
      timestampUtc: '2026-12-13T10:15:01.000Z',
      source: 'ring_buffer',
      xml: sampleDeadlockXmlA,
      xmlBytes: sampleDeadlockXmlA.length * 2,
      elapsedMs: 1
    }
    fixture.api.deadlocksList.mockResolvedValue({ ok: true, value: listResult })
    fixture.api.deadlocksGet.mockResolvedValue({ ok: true, value: getResult })

    const tabId = fixture.deadlocks.open('c1')
    await settled()
    const firstResultRef = fixture.deadlocks.get(tabId)?.detail?.result
    expect(firstResultRef).toBeDefined()
    expect(fixture.api.deadlocksGet).toHaveBeenCalledTimes(1)

    // Refresh with the same deadlock still selected: detail.result identity MUST stay identical.
    await fixture.deadlocks.refresh(tabId)
    await settled()
    expect(fixture.deadlocks.get(tabId)?.detail?.result).toBe(firstResultRef)
    expect(fixture.api.deadlocksGet).toHaveBeenCalledTimes(1)

    // DeadlockViewer skips canvas.setData when given a freshly parsed copy of the same graph,
    // and DOES call setData when switching to a different graph.
    const parsedA1 = parseDeadlockXml(sampleDeadlockXmlA)
    const parsedA2 = parseDeadlockXml(sampleDeadlockXmlA)
    const parsedB = parseDeadlockXml(sampleDeadlockXmlB)
    expect(parsedA1.ok && parsedA2.ok && parsedB.ok).toBe(true)
    if (!parsedA1.ok || !parsedA2.ok || !parsedB.ok) return

    const mounted = await mountInWorkbench(createElement(DeadlockViewer, { graph: parsedA1.graph }), fixture as unknown as Workbench)
    expect(canvasSetDataCalls).toHaveLength(0)

    await mounted.rerender(createElement(DeadlockViewer, { graph: parsedA2.graph }))
    expect(canvasSetDataCalls).toHaveLength(0)

    await mounted.rerender(createElement(DeadlockViewer, { graph: parsedB.graph }))
    expect(canvasSetDataCalls).toHaveLength(1)
  })
})
