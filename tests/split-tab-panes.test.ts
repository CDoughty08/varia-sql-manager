// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusedOutputOwner } from '../src/renderer/src/contributions/output-focus'
import { focusFacts } from '../src/renderer/src/core/contextkeys'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { outputTarget } from '../src/renderer/src/menus/targets'
import ResultPlans from '../src/renderer/src/plans/ResultPlans'
import OutputPane from '../src/renderer/src/results/OutputPane'
import { emptyLivePlan } from '../src/renderer/src/plans/live-model'
import EstimatedPlans, { EstimatedPlanChip } from '../src/renderer/src/plans/EstimatedPlans'
import ClientStatisticsPane from '../src/renderer/src/statistics/ClientStatisticsPane'
import type { PaneService } from '../src/renderer/src/services/panes'
import type { EstimatedPlanState } from '../src/renderer/src/services/queries'
import type { QueryResult } from '../src/shared/contracts'
import { deferred } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// This suite tests which query owns the mounted view. PlanViewer has its own worker and canvas suite; its toolbar's Plan History is real.
vi.mock('../src/renderer/src/plans/PlanViewer', async () => {
  const { default: PlanHistoryButton } = await import('../src/renderer/src/plans/PlanHistoryButton')
  return { default: ({ history }: { history?: boolean }) => createElement('div', {}, createElement('button', { 'data-plan-stub': '' }), history && createElement(PlanHistoryButton, { tool: true })) }
})

function bindPlans(panes: PaneService, onScreen: (id: string) => boolean = () => true) {
  panes.bindOutput({ onScreen, hostVisible: () => true, popout: () => false, subscribe: () => () => {} })
}

const statisticsSummary = (bytes: number): QueryResult => ({ status: 'completed', clientStatistics: { counters: { BytesSent: bytes }, collectionElapsedMs: bytes } }) as QueryResult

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

  it('protects only the visible estimate, and distinguishes released XML from errors and empty plans', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connect(connectionInfo('c1'))
    const tab = fixture.documents.create('Estimate.sql', 'SELECT 1', 'master', 'c1')
    const estimate = vi.spyOn(fixture.queries, 'estimate').mockResolvedValue(undefined)
    const panes = fixture.panes
    let minimized = false
    bindPlans(panes, () => !minimized)
    const state: EstimatedPlanState = { requestId: 'request', result: { plans: [], database: 'master' } }
    const draw = async (value: EstimatedPlanState, visible = true) => {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench,
          children: createElement(EstimatedPlans, { state: value, tabId: tab.id, visible }) }))
      })
    }
    const showing = () => panes.planOnScreen(tab.id, 'estimate', 'request')
    // Plan History is in the drawn plan's toolbar, and under the message of one that is not drawn.
    const history = () => [...host.querySelectorAll('button')].filter(button => (button.getAttribute('aria-label') ?? button.textContent) === 'Plan history (0)').map(button => !!button.closest('.empty-state'))
    await draw({ requestId: 'drawn', result: { plans: [{ xml: '<ShowPlanXML/>', batchNumber: 1, iteration: 1 }], database: 'master' } })
    expect([!!host.querySelector('[data-plan-stub]'), history()]).toEqual([true, [false]])
    await draw(state)
    expect(history()).toEqual([true])
    expect(host.textContent).toContain('returned no estimated plan')
    expect(showing()).toBe(true)
    expect(panes.planOnScreen(tab.id, 'live', 'request')).toBe(false)
    expect(panes.planOnScreen(tab.id, 'estimate', 'other')).toBe(false)
    minimized = true
    expect(showing()).toBe(false)
    minimized = false
    await draw(state, false)
    expect(showing()).toBe(false)
    await draw(state)
    expect(showing()).toBe(true)
    await draw({ requestId: 'request', released: true })
    expect(showing()).toBe(false)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(history()).toEqual([true])
    const detail = () => host.querySelector('.empty-state-detail')?.textContent
    expect(detail()).toContain('released this estimate')
    expect(detail()).toMatch(/Display Estimated Execution Plan to compile the current SQL again\.$/)
    await draw({ requestId: 'session', mode: 'session', released: true })
    expect(detail()).toMatch(/Display Estimated Plan in Query Session to compile the current SQL again\.$/)
    await act(async () => fixture.documents.update(tab.id, { connectionId: undefined }))
    expect(host.textContent).toContain('connected SQL Server query outside Multi-Server mode')
    expect(host.textContent).not.toContain('Display Estimated Execution Plan')
    expect(estimate).not.toHaveBeenCalled()
    await draw({ requestId: 'other', error: 'Compilation failed.' })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Estimated plan unavailable. Compilation failed.')
  })

  it('opens Plan History independently of a still-selected execution, and stops sampling for a replacement run', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const tab = f.documents.create('Live.sql', 'SELECT 1', 'master', 'c1')
    f.documents.update(tab.id, { includeLivePlan: true })
    const run = f.startQuery()
    const queryId = f.results.getSnapshot()[tab.id].queryId
    const workbench = f as unknown as Workbench
    // This query stays selected in its own group while the other group opens Plan History.
    f.editorGroups.update({ activeGroup: 'left', groups: [{ id: 'left', active: tab.id, documents: [tab.id] }] })
    cleanups.push(f.output.mount(tab.id, document))
    f.output.show(tab.id, 'plan')
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench,
        children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => f.documents.activate(tab.id) }) }))
    })
    const sampling = () => f.panes.livePlanVisible(tab.id, queryId)
    expect(sampling()).toBe(true)
    // A tool of the plan, not one more view beside the output's tabs.
    const history = host.querySelector<HTMLButtonElement>('.output-content button[aria-label="Plan history (0)"]')!
    expect(host.querySelector('.output-toolbar')!.innerHTML).not.toContain('Plan history')
    await act(async () => history.click())
    expect(f.documents.getSnapshot().activeId).toBe(f.planHistory.getSnapshot().documentId)
    expect(f.documents.get(f.documents.getSnapshot().activeId)?.kind).toBe('planHistory')
    const historyId = f.documents.getSnapshot().activeId
    act(() => f.editorGroups.update({ activeGroup: 'right', groups: [
      { id: 'left', active: tab.id, documents: [tab.id] }, { id: 'right', active: historyId, documents: [historyId] }
    ] }))
    expect(sampling()).toBe(true)
    expect(f.panes.planOnScreen(tab.id, 'live', queryId)).toBe(true)
    act(() => { f.workspace.switchTo('ssis') })
    expect(sampling()).toBe(true)
    expect(f.panes.planOnScreen(tab.id, 'live', queryId)).toBe(false)
    act(() => { f.results.begin(tab.id, 'next') })
    expect(sampling()).toBe(false)
    await act(async () => run.finish())
  })

  it('keeps the focus in the output when a run started from there replaces what had it, run after run', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    f.connect(connectionInfo('c1'))
    const tab = f.documents.create('Again.sql', 'SELECT 1', 'master', 'c1')
    f.documents.update(tab.id, { includeLivePlan: true })
    let run = f.startQuery()
    cleanups.push(f.output.mount(tab.id, document))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
        children: createElement(OutputPane, { tabId: tab.id, name: tab.name, cross: false, axis: 'below', activate: () => {} }) }))
    })
    // A press on its text or a blank part focuses the nearest element that takes the focus: the output itself.
    const pane = host.querySelector<HTMLElement>('.output-status, .run-summary, .output-toolbar')!.closest<HTMLElement>('[tabindex]')!
    pane.focus()
    expect(document.activeElement).toBe(pane)
    expect(focusFacts(document.activeElement, undefined).activePanel).toBe('output')
    expect(focusedOutputOwner(document.activeElement)).toBe(tab.id)
    for (let again = 0; again < 2; again++) {
      await act(async () => run.finish())
      await act(async () => f.output.show(tab.id, 'plan'))
      const plan = host.querySelector<HTMLElement>('[data-plan-stub]')!
      plan.focus()
      expect(document.activeElement).toBe(plan)
      await act(async () => { run = f.startQuery() })
      // The new run took the old plan with it. The shown view's tab has the focus, so F5 still belongs to the output.
      expect(plan.isConnected).toBe(false)
      expect(document.activeElement?.matches('[data-output-tab][aria-selected="true"]')).toBe(true)
    }
    await act(async () => run.finish())
    // An estimate has no run of its own, and replaces the run's plan, then the estimate before it.
    const plan = () => host.querySelector<HTMLElement>('[data-plan-stub]')!
    await act(async () => f.output.show(tab.id, 'plan'))
    for (let again = 0; again < 2; again++) {
      const answer = deferred<{ ok: true; value: { plans: { batchNumber: number; iteration: number; xml: string }[]; database: string } }>()
      Object.assign(f.api, { estimatePlan: () => answer.promise })
      const old = plan()
      old.focus()
      expect(document.activeElement).toBe(old)
      let estimated!: Promise<void>
      await act(async () => { estimated = f.queries.estimate(tab.id) })
      expect(old.isConnected).toBe(false)
      expect(document.activeElement?.matches('[data-output-tab="plan"][aria-selected="true"]')).toBe(true)
      await act(async () => { answer.resolve({ ok: true, value: { plans: [{ batchNumber: 1, iteration: 1, xml: '<ShowPlanXML />' }], database: 'master' } }); await estimated })
      expect(document.activeElement?.matches('[data-output-tab="plan"]')).toBe(true)
    }
  })

  it('registers the displayed run and drops it when a different or released snapshot arrives', async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const panes = fixture.panes
    bindPlans(panes)
    const show = async (queryId: string, released?: true) => {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children:
          createElement(ResultPlans, { tabId: 'a', queryId: 'shown', visible: true, plans: [],
            live: { queryId, running: true, model: emptyLivePlan, note: 'partial', released } }) }))
      })
    }
    await show('shown')
    expect(panes.planOnScreen('a', 'live', 'shown')).toBe(true)
    await show('reserved')
    expect(panes.planOnScreen('a', 'live', 'shown')).toBe(false)
    expect(panes.planOnScreen('a', 'live', 'reserved')).toBe(false)
    await show('shown')
    await show('shown', true)
    expect(panes.planOnScreen('a', 'live', 'shown')).toBe(false)
  })

  it('treats displaced graphs as hidden for sampling and eviction without hiding a newer run', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { panes } = fixture
    bindPlans(panes)
    panes.showPlan('a', 'live', 'run')
    panes.selectLivePlan('a', 'run')
    const samples: boolean[] = []
    panes.subscribeLiveVisibility(() => samples.push(panes.livePlanVisible('a', 'run')))
    const old = panes.pausePlan('a', 'live', 'run')
    expect(panes.planOnScreen('a', 'live', 'run')).toBe(false)
    const resume = panes.pausePlan('a', 'live', 'run')
    old()
    expect(panes.livePlanVisible('a', 'run')).toBe(false)
    resume()
    expect(samples).toEqual([false, false, true])
    expect(panes.planOnScreen('a', 'live', 'run')).toBe(true)
    panes.showPlan('b', 'estimate', 'request')
    panes.pausePlan('b', 'estimate', 'request')
    expect(panes.planOnScreen('b', 'estimate', 'request')).toBe(false)
    panes.showPlan('b', 'estimate', 'next')
    expect(panes.planOnScreen('b', 'estimate', 'next')).toBe(true)
  })

  it('keeps a newly mounted plan registered through a late cleanup', () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { panes } = fixture
    bindPlans(panes)
    const old = panes.showPlan('a', 'live', 'run')
    const now = panes.showPlan('a', 'live', 'run')
    const other = panes.showPlan('b', 'estimate', 'request')
    old.dispose()
    expect(panes.planOnScreen('a', 'live', 'run')).toBe(true)
    expect(panes.planOnScreen('b', 'estimate', 'request')).toBe(true)
    now.dispose()
    expect(panes.planOnScreen('a', 'live', 'run')).toBe(false)
    bindPlans(panes, () => false)
    expect(panes.planOnScreen('b', 'estimate', 'request')).toBe(false)
    other.dispose()
  })

  it('the estimate\'s chip targets its tabId rather than documents.active and updates disabled state reactively', async () => {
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
        children: createElement('section', { 'data-output-owner': tabA.id }, createElement(EstimatedPlanChip, { state, tabId: tabA.id }))
      }))
    })

    const chip = () => host.querySelector<HTMLButtonElement>('[data-estimated-plan-mode]')!
    const btn = () => Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Estimate in query session')!
    // Never `disabled`: the button keeps the focus, and takes it back from a prompt of its query.
    const unavailable = () => { expect(btn().disabled).toBe(false); return btn().getAttribute('aria-disabled') === 'true' }
    expect(chip().textContent).toBe('Estimated · Isolated')
    // A narrow pane cuts the chip's text off: its tooltip names the mode and the state whole.
    expect(chip().title).toBe('How this plan was estimated: Isolated')
    const draw = (value: EstimatedPlanState) => act(async () => root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench,
      children: createElement('section', { 'data-output-owner': tabA.id }, createElement(EstimatedPlanChip, { state: value, tabId: tabA.id })) })))
    for (const [value, status] of [[{ loading: true }, 'Compiling…'], [{ released: true }, 'Released'], [{ error: 'Failed' }, 'Unavailable']] as const) {
      await draw({ requestId: 'req-1', mode: 'isolated', ...value })
      expect([chip().textContent, chip().title]).toEqual([`Estimated · Isolated · ${status}`, `How this plan was estimated: Isolated · ${status}`])
    }
    await draw(state)
    expect(btn()).toBeUndefined()
    await act(async () => { chip().click() })
    expect(document.body.textContent).toContain('Submitted SQL is compiled without execution')
    // Drawn outside the output, the popover is still Tab A's: F5 in it runs that query.
    btn().focus()
    expect(host.contains(btn())).toBe(false)
    expect(focusFacts(document.activeElement, undefined).activePanel).toBe('output')
    expect(focusedOutputOwner(document.activeElement)).toBe(tabA.id)
    expect(unavailable()).toBe(false)

    // Clicking Estimate in Tab A's pane must estimate tabA, NOT active tabB.
    await act(async () => { btn().click() })
    expect(estimateSpy).toHaveBeenCalledWith(tabA.id, 'session')
    expect(btn()).toBeUndefined()
    await act(async () => { chip().click() })

    // Disconnecting Tab A's connection disables Tab A's button reactively even though Tab B is active.
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: undefined }) })
    expect(unavailable()).toBe(true)

    // Reattaching Tab A re-enables the button reactively.
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(unavailable()).toBe(false)

    // Running a document task disables the button reactively, and finishing re-enables it.
    const task = deferred<void>()
    let runningTask: Promise<void> | undefined
    await act(async () => { runningTask = fixture.documents.runTask(() => task.promise) })
    expect(unavailable()).toBe(true)
    await act(async () => { task.resolve(); await runningTask })
    expect(unavailable()).toBe(false)

    // Starting a query on Tab A disables Tab A's estimate button reactively even while Tab B stays idle.
    const pendingQuery = deferred<{ ok: true; value: QueryResult }>()
    fixture.api.execute.mockReturnValueOnce(pendingQuery.promise)
    let execPromise: Promise<void> | undefined
    await act(async () => { execPromise = fixture.queries.execute(tabA.id) })
    expect(unavailable()).toBe(true)
    estimateSpy.mockClear()
    await act(async () => { btn().focus(); btn().click() })
    expect(estimateSpy).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(btn())
    await act(async () => { pendingQuery.resolve({ ok: true, value: { status: 'completed', elapsedMs: 1, messages: [], resultSets: [] } as unknown as QueryResult }); await execPromise })
    expect(unavailable()).toBe(false)

    // Switching Tab A to BigQuery disables Tab A's estimate button reactively (SQL Server only).
    fixture.connect({ ...connectionInfo('bq1'), providerId: 'bigquery' })
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'bq1' }) })
    expect(unavailable()).toBe(true)
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(unavailable()).toBe(false)
  })

  it('restores the chosen execution per tab and grid selection and scroll per report across remounts', async () => {
    // happy-dom has no layout. Give the report a viewport smaller than the table so GridView can scroll.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(150)
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    fixture.connect(connectionInfo('c1'))
    const a = fixture.documents.create('TabA.sql', 'SELECT 1', 'master', 'c1')
    const b = fixture.documents.create('TabB.sql', 'SELECT 2', 'master', 'c1')
    const statistics = fixture.queries.statistics
    for (const [tab, prefix] of [[a, 'a'], [b, 'b']] as const) {
      for (const run of [1, 2]) {
        statistics.begin(tab.id, prefix + run, 'c1', 'master', false)
        statistics.finish(tab.id, prefix + run, statisticsSummary(run * 100))
      }
    }

    const mount = async (tabId: string) => {
      await act(async () => root.render(null))
      await act(async () => root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(ClientStatisticsPane, { tabId })
      })))
    }
    const execution = () => host.querySelector<HTMLSelectElement>('select[aria-label="Statistics execution"]')!
    const grid = () => host.querySelector<HTMLElement>('[role="grid"]')!
    const scroller = () => grid().querySelector<HTMLElement>('.rg-scroll')!
    const choose = (queryId: string) => act(() => {
      execution().value = queryId
      execution().dispatchEvent(new Event('change', { bubbles: true }))
    })
    const position = () => [execution().value, outputTarget(grid())!.live!.activeColumn(), scroller().scrollTop]
    const paint = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const move = async (columns: number, top: number) => {
      await act(async () => {
        for (let i = 0; i < columns; i++) grid().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        await paint()
        scroller().scrollTop = top
        scroller().dispatchEvent(new Event('scroll'))
        await paint()
      })
    }

    await mount(a.id)
    expect(position()).toEqual(['a2', 0, 0])
    choose('a1')
    await move(1, 72)
    choose('a2')
    expect(position()).toEqual(['a2', 0, 0])
    choose('a1')
    expect(position()).toEqual(['a1', 1, 72])

    await mount(b.id)
    expect(position()).toEqual(['b2', 0, 0])
    choose('b1')
    expect(position()).toEqual(['b1', 0, 0])
    await move(2, 120)
    await mount(a.id)
    expect(position()).toEqual(['a1', 1, 72])
    // A new sample changes the average column of an older report without moving its selection.
    act(() => statistics.begin(a.id, 'a3', 'c1', 'master', false))
    expect(position()).toEqual(['a1', 1, 72])
    act(() => statistics.finish(a.id, 'a3', statisticsSummary(300)))
    expect(outputTarget(grid())!.live!.columnName(4)).toBe('Average (3 runs)')
    expect(position()).toEqual(['a1', 1, 72])
    await mount(b.id)
    expect(position()).toEqual(['b1', 2, 120])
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

    fixture.queries.statistics.begin(tabA.id, 'q-a', 'c1', 'master', false)
    fixture.queries.statistics.finish(tabA.id, 'q-a', statisticsSummary(100))
    fixture.queries.statistics.begin(tabB.id, 'q-b', 'c1', 'master', false)
    fixture.queries.statistics.finish(tabB.id, 'q-b', statisticsSummary(200))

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
    const resetTarget = { tabId: tabA.id, state: { activeDocumentIsQuery: true, activeDocumentProvider: 'sqlserver', activeDocumentIsMultiServer: false, queryRunning: false, documentBusy: false } } as const
    await act(async () => { await fixture.commands.execute('query.resetClientStatistics', resetTarget, 'toolbar') })
    expect(fixture.queries.statistics.getSnapshot()[tabA.id]).toHaveLength(1)
    await act(async () => { fixture.documents.update(tabA.id, { connectionId: 'c1' }) })
    expect(resetBtn().disabled).toBe(false)

    // Clicking Reset Statistics in Tab A resets ONLY Tab A and preserves Tab B's statistics.
    await act(async () => { resetBtn().click() })
    expect(fixture.queries.statistics.getSnapshot()[tabA.id]).toBeUndefined()
    expect(fixture.queries.statistics.getSnapshot()[tabB.id]).toHaveLength(1)

    // A delayed reset from a closed pane must never fall back to the active query.
    await act(async () => { fixture.documents.activate(tabB.id); await fixture.documents.close(tabA.id) })
    expect(fixture.documents.get(tabA.id)).toBeUndefined()
    expect(fixture.documents.active?.id).toBe(tabB.id)
    await act(async () => { await fixture.commands.execute('query.resetClientStatistics', resetTarget, 'toolbar') })
    expect(fixture.queries.statistics.getSnapshot()[tabB.id]).toHaveLength(1)
  })
})
