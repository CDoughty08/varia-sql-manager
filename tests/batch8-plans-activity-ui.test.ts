// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { liveProbes } from '../src/shared/live/catalog'
import { tileSpecs } from '../src/shared/activity/catalog'
import { defaultSettings } from '../src/shared/settings/catalog'
import { operatorDiagnosticsSchema, planDocumentSchema, planNodeSchema } from '../src/shared/plans'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import ProcessesPane from '../src/renderer/src/activity/panes/ProcessesPane'
import RecentQueriesPane from '../src/renderer/src/activity/panes/RecentQueriesPane'
import TempDbMemoryPane from '../src/renderer/src/activity/panes/TempDbMemoryPane'
import { latestKnownValue, seriesIndex, tileReading } from '../src/renderer/src/activity/tiles'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import InlineError from '../src/renderer/src/kit/InlineError'
import ScriptDrawer from '../src/renderer/src/kit/ScriptDrawer'
import Tile from '../src/renderer/src/kit/Tile'
import { ChartView } from '../src/renderer/src/live/ChartView'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { MetricRing } from '../src/renderer/src/live/ring'
import PlanComparison from '../src/renderer/src/plans/PlanComparison'
import { PlanProperties } from '../src/renderer/src/plans/PlanProperties'
import RetainedPlans from '../src/renderer/src/plans/RetainedPlans'
import type { PlanExecutionContext, PlanOutcome, SnapshotSource } from '../src/renderer/src/plans/RetainedPlansService'
import QueryStoreDocument from '../src/renderer/src/query-store/QueryStoreDocument'
import { emptyDraft } from '../src/renderer/src/results/pivot'
import PivotPanel from '../src/renderer/src/results/PivotPanel'
import type { TabResults } from '../src/renderer/src/results/ResultsService'
import { computed } from './fixtures/css-cascade'
import { FakeCanvas, FakeChartEnvironment, fakeOwner } from './fixtures/fake-canvas'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop()
})

const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8')
const dark = resolveBuiltin('dark').colors

const sampleContext: PlanExecutionContext = {
  executionId: 'exec-1', tabId: 'tab-1', name: 'Query.sql', connectionId: 'c1', server: 'sql01', database: 'master',
  sql: 'SELECT 1', startLine: 1, sqlScope: 'document', startedAt: 1000, includeActualPlan: true, includeLivePlan: false
}
const sampleOutcome: PlanOutcome = { status: 'completed', endedAt: 1100, spid: 52, login: 'sa' }
const planSource = (key: string): SnapshotSource => ({
  key, label: key, captureType: 'actual', batchNumber: 1, iteration: 1, read: async () => ({ text: '<ShowPlanXML/>' })
})

function mount<P extends object>(Component: React.ComponentType<P>, props: P, workbench: Workbench) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return {
    host,
    async render(nextProps: P = props) {
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Component, nextProps) }))
      })
    }
  }
}

function fullWorkbench() {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  const themeSnapshot = { active: { colors: dark } }
  const workbench = {
    ...fixture,
    theme: { getSnapshot: () => themeSnapshot, subscribe: () => () => {}, accent: () => undefined }
  } as unknown as Workbench
  return { fixture, workbench }
}

describe('Batch 8 UI fixes (Plans, Query Store, Deadlocks, Logs, Activity Monitor, Shared controls)', () => {
  it('UI-158: Clear all snapshots asks at the button only when pinned plans exist, and moves focus to Compare plans', async () => {
    const { fixture, workbench } = fullWorkbench()
    await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('s1'), planSource('s2')])
    const entries = fixture.retainedPlans.getSnapshot().entries
    fixture.retainedPlans.pin(entries[0]!.id, true)
    const view = mount(RetainedPlans, { active: false }, workbench)
    await view.render()

    const clearAllBtn = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Clear all snapshots')!
    expect(clearAllBtn.getAttribute('aria-haspopup')).toBe('dialog')
    await act(async () => { clearAllBtn.click() })

    // Snapshot list stays intact until confirmed; alertdialog focuses Cancel as safe answer.
    expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(2)
    const dialog = document.querySelector('[role="alertdialog"][aria-label="Clear all snapshots"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('1 pinned plan')
    const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Cancel')!
    expect(cancelBtn.hasAttribute('data-autofocus')).toBe(true)

    // Cancelling leaves entries intact.
    await act(async () => { cancelBtn.click() })
    expect(document.querySelector('[role="alertdialog"][aria-label="Clear all snapshots"]')).toBeNull()
    expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(2)

    // Confirming clears all snapshots and focuses Compare plans instead of dropping focus to body.
    await act(async () => { clearAllBtn.click() })
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === 'Clear all snapshots')!
    await act(async () => { confirmBtn.click() })
    expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(0)
    const compareBtn = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Compare plans')!
    expect(document.activeElement).toBe(compareBtn)

    // Without pinned snapshots, Clear all snapshots clears immediately without a dialog and moves focus to Compare plans.
    await act(async () => { await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('s3')]) })
    await view.render()
    const clearAllUnpinned = [...view.host.querySelectorAll('button')].find(b => b.textContent === 'Clear all snapshots')!
    expect(clearAllUnpinned.getAttribute('aria-haspopup')).toBeNull()
    await act(async () => { clearAllUnpinned.click() })
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(fixture.retainedPlans.getSnapshot().entries).toHaveLength(0)
    expect(document.activeElement).toBe(compareBtn)
  })

  it('UI-159: PlanComparison toggles use shared pressed style and Compare selected plans uses primary look', async () => {
    const { fixture, workbench } = fullWorkbench()
    await fixture.retainedPlans.capture(sampleContext, sampleOutcome, [planSource('a'), planSource('b')])
    fixture.planHistory.beginComparison()
    const view = mount(PlanComparison, { active: false, close: () => {} }, workbench)
    await view.render()

    const buttons = [...view.host.querySelectorAll<HTMLButtonElement>('.comparison-controls button')]
    const compare = buttons.find(b => b.textContent === 'Compare selected plans')!
    const differences = buttons.find(b => b.textContent === 'Differences')!
    const pairing = buttons.find(b => b.textContent === 'Pairing list')!

    expect(compare.classList.contains('ui-button')).toBe(true)
    expect(compare.classList.contains('primary')).toBe(true)
    expect(differences.classList.contains('ui-button')).toBe(true)
    expect(pairing.classList.contains('ui-button')).toBe(true)

    const offStyle = computed(['button', '.ui-button'])
    const onStyle = computed(['button', '.ui-button', '[aria-pressed="true"]'])
    const onHoverStyle = computed(['button', '.ui-button', '[aria-pressed="true"]', ':hover', ':not(:disabled)', ':not([aria-disabled="true"])'])
    expect(onStyle.get('background-color')).toBe('var(--varia-list-activeSelectionBackground)')
    expect(onHoverStyle.get('background-color')).toBe('var(--varia-list-activeSelectionBackground)')
    expect(onStyle.get('background-color')).not.toBe(offStyle.get('background-color'))

    // Forced-colors: enabled pressed uses Highlight/HighlightText, focused adds a HighlightText ring, disabled uses GrayText.
    const hcEnabled = computed(['button', '.ui-button', '[aria-pressed="true"]', ':not(:disabled)', ':not([aria-disabled="true"])'], true)
    expect(hcEnabled.get('forced-color-adjust')).toBe('none')
    expect(hcEnabled.get('background-color')).toBe('Highlight')
    expect(hcEnabled.get('color')).toBe('HighlightText')
    expect(hcEnabled.get('border-color')).toBe('Highlight')

    const hcFocused = computed(['button', '.ui-button', '[aria-pressed="true"]', ':not(:disabled)', ':not([aria-disabled="true"])', ':focus-visible'], true)
    expect(hcFocused.get('outline-color')).toBe('2px solid HighlightText')
    expect(hcFocused.get('outline-offset')).toBe('-3px')

    for (const disabledToken of [':disabled', '[aria-disabled="true"]']) {
      const hcDisabled = computed(['button', '.ui-button', '[aria-pressed="true"]', disabledToken], true)
      expect(hcDisabled.get('opacity'), disabledToken).toBe('1')
      expect(hcDisabled.get('color'), disabledToken).toBe('GrayText')
      expect(hcDisabled.get('background-color'), disabledToken).toBe('transparent')
      expect(hcDisabled.get('border-color'), disabledToken).toBe('GrayText')
    }
  })

  it('UI-160 & UI-316: Sessions uses Segmented for View and shows an empty message with Clear filters when filtered to 0 rows', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.activity.open('c1')
    fixture.activity.setProcessesFilter(docId, { text: 'zzz' })
    const handle = fixture.activity.handle(docId)!
    const snapshot = { ...handle.getSnapshot(), status: 'live', probes: { 'activity.sessions': { state: 'fresh', intervalMs: 2000, effectiveIntervalMs: 2000, lastSampleAt: Date.now() } } } as unknown as LiveSnapshot
    const tableHandle = { getSnapshot: () => ({ rowsAvailable: 0, state: 'complete', truncated: undefined }), subscribe: () => () => {}, requestWindow: () => {}, row: () => undefined }
    vi.spyOn(handle, 'table').mockReturnValue({ probe: 'activity.sessions', table: 0, descriptor: { resultId: 1, index: 0, columns: [], rowsRead: 0, rowsStored: 0, rowsAvailable: 0, truncated: undefined }, generation: 1, handle: tableHandle } as never)

    const view = mount(ProcessesPane, { state: fixture.activity.get(docId)!, handle, snapshot, facts: { facets: {}, status: {} }, labelledBy: 'tab-sessions' }, workbench)
    await view.render()

    // UI-316: View is a radiogroup (Segmented), Show remains Chips.
    const viewGroup = view.host.querySelector('[role="radiogroup"][aria-label="View"]')!
    expect(viewGroup).not.toBeNull()
    expect(viewGroup.querySelectorAll('[role="radio"]').length).toBeGreaterThanOrEqual(4)
    const showGroup = view.host.querySelector('[role="group"][aria-label="Show"]')!
    expect(showGroup.querySelectorAll('button.chip')).toHaveLength(2)

    // UI-160: Empty filtered grid shows message + Clear filters button that resets the filter and focuses the filter box.
    const emptyBox = view.host.querySelector('.activity-pane-empty')!
    expect(emptyBox.textContent).toContain('No sessions match the filters.')
    const clearBtn = emptyBox.querySelector('button')!
    expect(clearBtn.textContent).toBe('Clear filters')
    await act(async () => { clearBtn.click() })
    expect(fixture.activity.get(docId)!.processes.text).toBe('')
    const filterInput = view.host.querySelector<HTMLInputElement>('input[type="search"]')!
    expect(document.activeElement).toBe(filterInput)
  })

  it('UI-316: Recent Expensive Queries uses Segmented for Rank by and keeps Chip for Show', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.activity.open('c1')
    const handle = fixture.activity.handle(docId)!
    const snapshot = { ...handle.getSnapshot(), status: 'live' } as LiveSnapshot

    const view = mount(RecentQueriesPane, { state: fixture.activity.get(docId)!, handle, snapshot }, workbench)
    await view.render()

    const rankGroup = view.host.querySelector('[role="radiogroup"][aria-label="Rank by"]')!
    expect(rankGroup).not.toBeNull()
    expect(rankGroup.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('CPU')
    const showGroup = view.host.querySelector('[role="group"][aria-label="Show"]')!
    expect(showGroup.querySelectorAll('button.chip')).toHaveLength(1)
  })

  it('UI-161: Activity Monitor shows Resume with play icon when paused, reserving width so controls stay put', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.activity.open('c1')
    const view = mount(ActivityMonitor, { documentId: docId }, workbench)
    await view.render()

    const toggleBtn = () => view.host.querySelector<HTMLButtonElement>('[data-command="activity.togglePause"]')!
    expect(toggleBtn().textContent).toBe('Pause')
    expect(toggleBtn().getAttribute('data-reserve')).toBe('Resume')
    expect(toggleBtn().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('debug-pause')

    await act(async () => { fixture.activity.togglePause(docId) })
    expect(toggleBtn().textContent).toBe('Resume')
    expect(toggleBtn().getAttribute('data-reserve')).toBe('Resume')
    expect(toggleBtn().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('play')
  })

  it('UI-208: Query Store ScriptDrawer opens auto-sized to its script lines until manually resized', () => {
    const autoHtml = renderToStaticMarkup(createElement(ScriptDrawer, {
      id: 'qs-1', open: true, size: 0.28, autoSize: true,
      content: { state: 'ready', text: 'EXEC sys.sp_query_store_force_plan @query_id = 1, @plan_id = 2;\nGO' },
      onToggle: () => {}, onResize: () => {}, onDeliver: () => {}
    }))
    expect(autoHtml).toContain('data-auto-size=""')
    expect(autoHtml).not.toContain('flex-basis:28%')
    expect(autoHtml).toContain('rows="2"')

    const manualHtml = renderToStaticMarkup(createElement(ScriptDrawer, {
      id: 'qs-1', open: true, size: 0.4, autoSize: false,
      content: { state: 'ready', text: 'SELECT 1;' },
      onToggle: () => {}, onResize: () => {}, onDeliver: () => {}
    }))
    expect(manualHtml).not.toContain('data-auto-size')
    expect(manualHtml).toContain('flex-basis:40%')
  })

  it('UI-208: QueryStoreDocument locks plan height when Script opens and releases it on Script resize or window resize', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = 'qs-lock-test'
    const baseDoc = {
      documentId: docId,
      connectionId: 'c1',
      serverLabel: 'sql01',
      database: 'AppData',
      disconnected: false,
      view: 'tracked' as const,
      window: '1h' as const,
      metric: 'duration' as const,
      statistic: 'avg' as const,
      searchText: '',
      loadingOverview: false,
      loadingRanked: false,
      loadingDetail: false,
      loadingPlanXml: false,
      executingAction: false,
      rows: [{
        queryId: 42, objectName: 'dbo.GetOrders', queryTextPreview: 'SELECT 1', planCount: 1, executions: 10,
        totalDurationMs: 50, avgDurationMs: 5, totalCpuMs: 20, avgCpuMs: 2, totalLogicalReads: 100, avgLogicalReads: 10,
        totalLogicalWrites: 0, avgLogicalWrites: 0, totalPhysicalReads: 0, avgPhysicalReads: 0, totalRowCount: 10, avgRowCount: 1,
        totalMemoryGrantKb: 0, avgMemoryGrantKb: 0, totalTempdbSpaceUsedKb: 0, avgTempdbSpaceUsedKb: 0,
        hasForcedPlan: false, hasForceFailure: false, lastExecutionTime: ''
      }],
      rowsTruncated: false,
      selectedQueryId: 42,
      selectedPlanId: 7,
      detail: {
        queryId: 42, objectName: 'dbo.GetOrders', sqlText: 'SELECT 1', sqlTruncated: false,
        plans: [{ planId: 7, isForcedPlan: false, isParallelPlan: false, forceFailureCount: 0, lastForceFailureReasonDesc: '', planTypeDesc: '', compatibilityLevel: 160, queryPlanHash: '0x01', executions: 10, avgDurationMs: 5, avgCpuMs: 2, avgLogicalReads: 10, avgLogicalWrites: 0, avgPhysicalReads: 0, avgRowCount: 1, avgMemoryGrantKb: 0, avgTempdbSpaceUsedKb: 0, totalDurationMs: 50, totalCpuMs: 20, totalLogicalReads: 100, firstExecutionTime: '', lastExecutionTime: '' }],
        intervals: []
      },
      script: { open: false, size: 0.28, autoSize: true, content: { state: 'idle' as const } }
    }
    fixture.queryStore.seedDocument(baseDoc)
    const view = mount(QueryStoreDocument, { documentId: docId }, workbench)
    await view.render()

    const planWrap = view.host.querySelector<HTMLDivElement>('.qs-plan-viewer-wrap')!
    expect(planWrap).not.toBeNull()
    Object.defineProperty(planWrap, 'clientHeight', { value: 360, configurable: true })

    // Re-trigger closed measurement via a query change so lastPlanHeight captures 360.
    await act(async () => {
      fixture.queryStore.seedDocument({ ...baseDoc, selectedQueryId: 43, detail: { ...baseDoc.detail, queryId: 43 } })
    })
    await view.render()
    expect(fixture.queryStore.getSnapshot().documents[docId]!.script.autoSize).toBe(true)

    // Opening Script locks planWrap minHeight to 360px.
    await act(async () => { fixture.queryStore.toggleScriptDrawer(docId) })
    await view.render()
    expect(planWrap.style.minHeight).toBe('360px')

    // Resizing the Script drawer clears autoSize and releases lockedPlanHeight.
    await act(async () => { fixture.queryStore.resizeScriptDrawer(docId, 0.35) })
    await view.render()
    expect(fixture.queryStore.getSnapshot().documents[docId]!.script.autoSize).toBe(false)
    expect(planWrap.style.minHeight).toBe('')

    // Closing and reopening locks again; window resize releases the lock.
    await act(async () => { fixture.queryStore.toggleScriptDrawer(docId) })
    await view.render()
    await act(async () => { fixture.queryStore.toggleScriptDrawer(docId) })
    await view.render()
    expect(planWrap.style.minHeight).toBe('360px')

    await act(async () => { window.dispatchEvent(new Event('resize')) })
    await view.render()
    expect(planWrap.style.minHeight).toBe('')
  })

  it('UI-209: Tracked Queries puts the search form in the Ranked queries header instead of the shared toolbar', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.queryStore.open('c1', 'AppData')
    fixture.queryStore.setView(docId, 'tracked')
    const view = mount(QueryStoreDocument, { documentId: docId }, workbench)
    await view.render()

    const toolbar = view.host.querySelector('.qs-toolbar')!
    const rankedHead = view.host.querySelector('.qs-ranked-pane .qs-pane-head')!
    expect(toolbar.querySelector('.qs-search-form')).toBeNull()
    expect(rankedHead.querySelector('.qs-search-form')).not.toBeNull()
    expect(rankedHead.querySelector('input[aria-label="Query ID or SQL text"]')).not.toBeNull()
    expect([...rankedHead.querySelectorAll('button')].some(b => b.textContent === 'Find')).toBe(true)
  })

  it('UI-210: Buffer Pool start page uses concise title/copy and does not duplicate the toolbar button', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.activity.open('c1')
    fixture.activity.setTempDbMemoryView(docId, 'bufferPool')
    const handle = fixture.activity.handle(docId)!
    const snapshot = { ...handle.getSnapshot(), status: 'live' } as LiveSnapshot

    const html = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(TempDbMemoryPane, { state: fixture.activity.get(docId)!, handle, snapshot })
    }))
    expect(html).toContain('>Buffer Pool</p>')
    expect(html).not.toContain('Manual One-Shot')
    expect(html).not.toContain('live timer')
    expect(html.match(/Capture Buffer Pool Snapshot…/g)?.length).toBe(2) // toolbar button + sentence reference, not two buttons
  })

  it('UI-211 & UI-213 & UI-326: CSS rules wrap missing index names & deadlock Lock Matrix resources and align Log File Viewer strips', () => {
    const css = read('src', 'renderer', 'src', 'styles.css')
    expect(css).toMatch(/\.plan-inspector p, \.plan-inspector dd, \.plan-inspector dt, \.plan-inspector strong, \.plan-inspector li \{ overflow-wrap: anywhere; \}/)
    expect(css).toMatch(/\.deadlock-matrix td:last-child, \.deadlock-matrix td:last-child \.deadlock-matrix-link \{ white-space: normal; overflow-wrap: anywhere; \}/)
    const railTop = computed(['div', '.lfv-rail-top'])
    const tools = computed(['div', '.lfv-tools'])
    expect(railTop.get('padding-top')).toBe(tools.get('padding-top'))
    expect(railTop.get('padding-bottom')).toBe(tools.get('padding-bottom'))
  })

  it('UI-212 & UI-160 (plan outline): PlanViewer uses concise match count and renders No operators match + Clear filters', () => {
    const src = read('src', 'renderer', 'src', 'plans', 'PlanViewer.tsx')
    expect(src).toContain("counted(shown.length, 'match', 'matches')")
    expect(src).toContain('No operators match.')
    expect(src).toContain('Clear filters')
    expect(src).not.toContain("'matching operator'")
  })

  it('UI-221: Tile reserves context line height when requested and ChartView uses relative labels before first sample', () => {
    const reservedHtml = renderToStaticMarkup(createElement(Tile, { caption: 'Active Requests', reserveContext: true }))
    expect(reservedHtml).toContain('class="tile-context"')
    const plainHtml = renderToStaticMarkup(createElement(Tile, { caption: 'Executions' }))
    expect(plainHtml).not.toContain('class="tile-context"')

    // ChartView draws relative labels ("1 min ago" / "now") before the first sample arrives.
    const owner = fakeOwner(), env = new FakeChartEnvironment()
    env.time = 1_000_000
    const canvas = new FakeCanvas(owner, 400, 100), root = owner.createElement('div')
    const view = new ChartView({
      canvas: canvas as unknown as HTMLCanvasElement, root: root as unknown as HTMLElement,
      ring: () => undefined, title: 'CPU', series: [{ index: 0, label: 'CPU', color: 'charts.blue' }],
      scale: { unit: 'percent', max: 100 }, window: { spanMs: 60_000, end: 'live' }, labels: 'axes', colors: dark, current: false, env
    })
    env.flush()
    expect(canvas.context.texts.slice(3).map(t => t.text)).toEqual(['1 min ago', 'now'])
    view.dispose()
  })

  it('UI-237: Disconnecting keeps the last known server facts dimmed and renders the banner inline on one line', async () => {
    const { fixture, workbench } = fullWorkbench()
    fixture.connect(connectionInfo('c1'))
    const docId = fixture.activity.open('c1')
    const handle = fixture.activity.handle(docId)!
    const view = mount(ActivityMonitor, { documentId: docId }, workbench)
    await view.render()

    const initialFacts = [...view.host.querySelectorAll('.document-facts dd')].map(el => el.textContent)
    expect(initialFacts.length).toBeGreaterThanOrEqual(2)
    expect(view.host.querySelector('[data-activity-disconnected]')).toBeNull()

    // Disconnect server and mark handle ended/disconnected.
    const ended = { ...handle.getSnapshot(), status: 'ended', ended: { ended: 'disconnected' } } as LiveSnapshot
    vi.spyOn(handle, 'getSnapshot').mockReturnValue(ended)
    await act(async () => { fixture.connections.remove('c1') })
    await view.render()

    const afterFacts = [...view.host.querySelectorAll('.document-facts dd')].map(el => el.textContent)
    expect(afterFacts).toEqual(initialFacts)
    expect(view.host.querySelector('[data-activity-disconnected]')).not.toBeNull()
    const banner = view.host.querySelector('.activity-banner')!
    expect(banner.hasAttribute('data-inline')).toBe(true)

    const inlineHtml = renderToStaticMarkup(createElement(InlineError, { inline: true, copy: false, message: 'Disconnected.' }))
    expect(inlineHtml).toContain('data-inline=""')
  })

  it('UI-248: Rate tiles keep their last known value dimmed across a resume baseline NaN sample', () => {
    const overviewSeries = liveProbes['activity.overview'].series!.length
    const ring = new MetricRing(16, overviewSeries)
    const row1: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
    row1[seriesIndex('batchRequests')] = 420
    row1[seriesIndex('compilations')] = 15
    ring.push(1000, row1)

    // Resume baseline sample: rate series are null/NaN.
    const row2: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
    ring.push(12000, row2)

    expect(latestKnownValue(ring, 'batchRequests')).toEqual({ value: 420, stale: true })
    const batchTile = tileSpecs.find(spec => spec.caption === 'Batch Requests/sec')!
    const reading = tileReading(batchTile, ring, defaultSettings)
    expect(reading.value).toBe('420')
    expect(reading.brief).toBe('15/s compiles')
    expect(reading.stale).toBe(true)

    // Next sample delivers a fresh rate: no longer stale.
    const row3: (number | null)[] = Array.from({ length: overviewSeries }, () => null)
    row3[seriesIndex('batchRequests')] = 510
    ring.push(14000, row3)
    const fresh = tileReading(batchTile, ring, defaultSettings)
    expect(fresh.value).toBe('510')
    expect(fresh.stale).toBeUndefined()
  })

  it('UI-267: PlanProperties omits duplicate raw thread counters, fixes 1 entry grammar, hides empty Object, and says None for empty lists', () => {
    const diag = operatorDiagnosticsSchema.parse({
      estimatedExecutions: 1, parallel: false, estimatedExecutionMode: 'Row',
      predicates: [], outputColumns: [], warnings: [], spills: [],
      threads: [{
        thread: 0, rows: 1000, rowsRead: 1000, executions: 1, cpuMs: 5, elapsedMs: 12, executionMode: 'Row',
        properties: [
          { name: 'Thread', value: '0' },
          { name: 'ActualRows', value: '1000' },
          { name: 'ActualRowsRead', value: '1000' },
          { name: 'ActualExecutions', value: '1' },
          { name: 'ActualCPUms', value: '5' },
          { name: 'ActualElapsedms', value: '12' },
          { name: 'ActualExecutionMode', value: 'Row' },
          { name: 'ActualLogicalReads', value: '42' }
        ]
      }],
      runtimeDetailsAvailable: true
    })
    const sortNode = planNodeSchema.parse({
      id: 'n1', nodeId: '1', physicalOp: 'Sort', logicalOp: 'Sort', object: '',
      estimatedRows: 1000, actualRows: 1000, cpuMs: 5, elapsedMs: 12, executions: 1,
      warnings: [], properties: [{ name: 'ActualRows', value: '1000' }], diagnostics: diag
    })
    const stmt = planDocumentSchema.parse({
      version: '1.6', build: '', notices: [],
      statements: [{ id: 's1', text: 'SELECT 1', type: 'SELECT', warnings: [], nodes: [sortNode], diagnostics: { degreeOfParallelism: 1, memoryGrant: [], warnings: [], missingIndexes: [], parameters: [] } }]
    }).statements[0]
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: { menuTargets: { register() {} } } as unknown as Workbench,
      children: createElement(PlanProperties, { statement: { ...stmt, sourceKey: 's1' }, node: sortNode })
    }))

    expect(html).toContain('Thread runtime (1 entry)')
    expect(html).not.toContain('1 retained entries')
    expect(html).not.toContain('<dt>Object</dt>')
    expect(html).toContain('Predicates (0)</span></summary><p>None.</p>')
    expect(html).toContain('Output columns (0)</span></summary><p>None.</p>')
    expect(html).toContain('Parameters (0)</span></summary><p>None.</p>')

    // Thread section omits duplicate raw attributes but preserves non-friendly XML attributes (ActualLogicalReads).
    const threadSlice = html.slice(html.indexOf('Thread 0 · entry 1'), html.indexOf('Operator properties'))
    expect(threadSlice).toContain('<dt>Rows</dt><dd>1,000</dd>')
    expect(threadSlice).not.toContain('<dt>ActualRows</dt>')
    expect(threadSlice).not.toContain('<dt>ActualElapsedms</dt>')
    expect(threadSlice).toContain('<dt>ActualLogicalReads</dt><dd>42</dd>')
    // Operator properties still keeps the raw list.
    expect(html.slice(html.indexOf('Operator properties'))).toContain('<dt>ActualRows</dt><dd>1000</dd>')
  })

  it('UI-287: Pivot panel, column filter, plan outline ranking, and object dialog Script use shared 26 px ui-field/ui-button classes', () => {
    const planViewerSrc = read('src', 'renderer', 'src', 'plans', 'PlanViewer.tsx')
    expect(planViewerSrc).toContain('className="ui-field plan-ranking"')
    const columnFilterSrc = read('src', 'renderer', 'src', 'results', 'ColumnFilterPopover.tsx')
    expect(columnFilterSrc).toContain('<select className="ui-field" aria-label="Order values by"')
    expect(columnFilterSrc).toContain('<select className="ui-field" aria-label="Condition"')
    expect(columnFilterSrc).toContain('<button type="submit" className="ui-button primary"')
    const objectDialogSrc = read('src', 'renderer', 'src', 'dialogs', 'ObjectDialog.tsx')
    expect(objectDialogSrc).toContain('className="ui-button object-dialog-script-main"')
    expect(objectDialogSrc).toContain('className="ui-button object-dialog-script-arrow"')

    const pivot = { subscribe: () => () => {}, getSnapshot: () => ({ tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: emptyDraft, running: false } }, info: new Map() }), canPivot: () => true, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
    const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => undefined }
    const handle = { getSnapshot: () => ({ state: 'complete' }) }
    const descriptor = { kind: 'rows', rowsStored: 3, columns: [{ name: 'Region', dataType: 'nvarchar(10)', wire: 'text', nullable: true }] }
    const tab = { sets: [{ key: 'e1', number: 1, descriptor, handle, label: 'Result 1' }] } as unknown as TabResults
    const html = renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: { pivot, results } as unknown as Workbench,
      children: createElement(PivotPanel, { tabId: 't', tab })
    }))
    expect(html).toContain('class="ui-button" data-control-variant="secondary"')
    expect(html).toContain('class="ui-button primary"')
    expect(html).toContain('class="ui-field" aria-label="Add row group"')
  })
})
