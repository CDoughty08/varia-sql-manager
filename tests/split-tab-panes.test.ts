// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import EstimatedPlans from '../src/renderer/src/plans/EstimatedPlans'
import ClientStatisticsPane from '../src/renderer/src/statistics/ClientStatisticsPane'
import type { EstimatedPlanState } from '../src/renderer/src/services/queries'
import type { QueryResult } from '../src/shared/contracts'
import { deferred } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('split-tab and popout panes target their own tabId (H46)', () => {
  let root: Root
  let host: HTMLElement
  const cleanups: (() => void)[] = []

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    cleanups.splice(0).forEach(fn => fn())
    vi.restoreAllMocks()
  })

  it('EstimatedPlans targets its tabId rather than documents.active and updates disabled state reactively', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connect(connectionInfo('c1'))
    const tabA = fixture.documents.create('TabA.sql', 'SELECT 1', 'master', 'c1')
    const tabB = fixture.documents.create('TabB.sql', 'SELECT 2', 'master', 'c1')
    fixture.documents.activate(tabB.id)
    expect(fixture.documents.active?.id).toBe(tabB.id)

    const estimateSpy = vi.spyOn(fixture.queries, 'estimate').mockResolvedValue(undefined)
    const state: EstimatedPlanState = { requestId: 'req-1', mode: 'isolated', result: { plans: [], database: 'master' } }

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(EstimatedPlans, { state, tabId: tabA.id, visible: true })
      }))
    })

    const btn = () => host.querySelector<HTMLButtonElement>('.estimated-plan-context button')!
    expect(btn().disabled).toBe(false)

    // Clicking Estimate in Tab A's pane must estimate tabA, NOT active tabB.
    await act(async () => { btn().click() })
    expect(estimateSpy).toHaveBeenCalledWith(tabA.id, 'session')

    // Disconnecting Tab A's connection disables Tab A's button reactively even though Tab B is active.
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: undefined }) })
    expect(btn().disabled).toBe(true)

    // Reattaching Tab A re-enables the button reactively.
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(btn().disabled).toBe(false)

    // Running a document task disables the button reactively, and finishing re-enables it.
    const task = deferred<void>()
    let runningTask: Promise<void> | undefined
    await act(async () => { runningTask = fixture.documents.runTask(() => task.promise) })
    expect(btn().disabled).toBe(true)
    await act(async () => { task.resolve(); await runningTask })
    expect(btn().disabled).toBe(false)

    // Starting a query on Tab A disables Tab A's estimate button reactively even while Tab B stays idle.
    const pendingQuery = deferred<{ ok: true; value: QueryResult }>()
    fixture.api.execute.mockReturnValueOnce(pendingQuery.promise)
    let execPromise: Promise<void> | undefined
    await act(async () => { execPromise = fixture.queries.execute(tabA.id) })
    expect(btn().disabled).toBe(true)
    await act(async () => { pendingQuery.resolve({ ok: true, value: { status: 'completed', elapsedMs: 1, messages: [], resultSets: [] } as unknown as QueryResult }); await execPromise })
    expect(btn().disabled).toBe(false)

    // Switching Tab A to BigQuery disables Tab A's estimate button reactively (SQL Server only).
    fixture.connect({ ...connectionInfo('bq1'), providerId: 'bigquery' })
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'bq1' }) })
    expect(btn().disabled).toBe(true)
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(btn().disabled).toBe(false)
  })

  it('ClientStatisticsPane resets only its own tabId even when another tab is active and running or multi-server', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connect(connectionInfo('c1'))
    const tabA = fixture.documents.create('TabA.sql', 'SELECT 1', 'master', 'c1')
    const tabB = fixture.documents.create('TabB.sql', 'SELECT 2', 'master', 'c1')
    // Make a non-query custom document active (and keep Tab B's statistics too) so active-tab precondition would reject a bare command!
    const customDoc = fixture.documents.openCustom('tableDesigner', 'Designer', 'c1', 'master')
    fixture.documents.activate(customDoc.id)
    expect(fixture.documents.active?.id).toBe(customDoc.id)

    const summary = (bytes: number): QueryResult => ({ status: 'completed', clientStatistics: { counters: { BytesSent: bytes }, collectionElapsedMs: bytes } }) as QueryResult
    fixture.queries.statistics.begin(tabA.id, 'q-a', 'c1', 'master', false)
    fixture.queries.statistics.finish(tabA.id, 'q-a', summary(100))
    fixture.queries.statistics.begin(tabB.id, 'q-b', 'c1', 'master', false)
    fixture.queries.statistics.finish(tabB.id, 'q-b', summary(200))

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(ClientStatisticsPane, { tabId: tabA.id })
      }))
    })

    const resetBtn = () => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Reset Statistics')!
    expect(resetBtn().disabled).toBe(false)

    // Starting a query on Tab A disables Tab A's Reset Statistics reactively even while Tab B stays idle.
    const pendingQuery = deferred<{ ok: true; value: QueryResult }>()
    fixture.api.execute.mockReturnValueOnce(pendingQuery.promise)
    let execPromise: Promise<void> | undefined
    await act(async () => { execPromise = fixture.queries.execute(tabA.id) })
    expect(resetBtn().disabled).toBe(true)
    await act(async () => { pendingQuery.resolve({ ok: true, value: { status: 'completed', elapsedMs: 1, messages: [], resultSets: [] } as unknown as QueryResult }); await execPromise })
    expect(resetBtn().disabled).toBe(false)

    // Switching Tab A to BigQuery disables Reset Statistics reactively and refuses command execution.
    fixture.connect({ ...connectionInfo('bq1'), providerId: 'bigquery' })
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'bq1' }) })
    expect(resetBtn().disabled).toBe(true)
    await act(async () => { await fixture.commands.execute('query.resetClientStatistics', { tabId: tabA.id, state: { activeDocumentIsQuery: true, activeDocumentProvider: 'sqlserver', activeDocumentIsMultiServer: false, queryRunning: false, documentBusy: false } }, 'toolbar') })
    expect(fixture.queries.statistics.getSnapshot()[tabA.id]).toHaveLength(1)
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(resetBtn().disabled).toBe(false)

    // Clicking Reset Statistics in Tab A resets ONLY Tab A and preserves Tab B's statistics.
    await act(async () => { resetBtn().click() })
    expect(fixture.queries.statistics.getSnapshot()[tabA.id]).toBeUndefined()
    expect(fixture.queries.statistics.getSnapshot()[tabB.id]).toHaveLength(1)
  })
})
