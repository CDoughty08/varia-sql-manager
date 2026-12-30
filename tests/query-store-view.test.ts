// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, onTestFinished, vi } from 'vitest'
import ScriptDrawer from '../src/renderer/src/kit/ScriptDrawer'
import QueryStoreDocument from '../src/renderer/src/query-store/QueryStoreDocument'
import { computed } from './fixtures/css-cascade'
import { connectionInfo } from './fixtures/workbench'
import { frameLimits, scriptSizeKey } from '../src/renderer/src/kit/document-frame'
import { mount, themedWorkbench } from './fixtures/mounted-workbench'

it('opens the Script drawer as high as its script until it is resized', () => {
  const autoHtml = renderToStaticMarkup(createElement(ScriptDrawer, {
    id: 'qs-1', open: true, size: 0.28, autoSize: true,
    content: { state: 'ready', text: 'EXEC sys.sp_query_store_force_plan @query_id = 1, @plan_id = 2;\nGO' },
    onToggle: () => {}, onResize: () => {}, onDeliver: () => {}
  }))
  expect(autoHtml).toContain('data-auto-size=""')
  expect(autoHtml).not.toContain('flex-basis:28%')
  expect(autoHtml).toContain('rows="2"')
  // The plan above scrolls: the drawer never shrinks under its script.
  expect(computed(['.document-script', '[data-auto-size]']).get('flex')).toBe('0 0 auto')

  const manualHtml = renderToStaticMarkup(createElement(ScriptDrawer, {
    id: 'qs-1', open: true, size: 0.4, autoSize: false,
    content: { state: 'ready', text: 'SELECT 1;' },
    onToggle: () => {}, onResize: () => {}, onDeliver: () => {}
  }))
  expect(manualHtml).not.toContain('data-auto-size')
  expect(manualHtml).toContain('flex-basis:40%')
})

it('gives the empty line after a script\'s last line end its room, and reports the drawer\'s own height on its splitter', async () => {
  const { workbench } = themedWorkbench()
  const box = (height: number) => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: height, width: 100, height, toJSON: () => ({}) }) as DOMRect
  const measured = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return box(this.matches('.document-script') ? 100 : this.matches('.document-frame') ? 1_000 : 0) })
  onTestFinished(() => measured.mockRestore())
  const resized = vi.fn()
  const Page = ({ autoSize }: { readonly autoSize: boolean }) => createElement('div', { className: 'document-frame' }, createElement(ScriptDrawer, {
    id: 'qs-1', open: true, size: 0.28, autoSize, content: { state: 'ready', text: 'SELECT 1;\nGO\n' }, onToggle: () => {}, onResize: resized, onDeliver: () => {}
  }))
  const view = mount(Page, { autoSize: true }, workbench)
  await view.render()
  expect(view.host.querySelector('textarea')!.getAttribute('rows')).toBe('3')
  const splitter = view.host.querySelector('[role="separator"]')!, range = () => ['aria-valuemin', 'aria-valuenow'].map(name => Number(splitter.getAttribute(name)))
  expect(range()).toEqual([10, 10])
  await act(async () => { splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
  expect(resized).toHaveBeenCalledExactlyOnceWith(scriptSizeKey(0.1, 'ArrowUp'))
  await view.render({ autoSize: false })
  expect(range()).toEqual([Math.round(frameLimits.scriptMinimum * 100), 28])
})

const planDocument = {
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
    queryId: 42, objectId: 100, objectName: 'dbo.GetOrders', sqlPreview: 'SELECT 1', executions: 10, metricValue: 5,
    planCount: 1, hasForcedPlan: false, hasForceFailure: false, lastExecutionTime: ''
  }],
  rowsTruncated: false,
  selectedQueryId: 42,
  selectedPlanId: 7,
  detail: {
    queryId: 42, objectId: 100, objectName: 'dbo.GetOrders', sqlText: 'SELECT 1', sqlTruncated: false,
    plans: [{ planId: 7, queryId: 42, isForcedPlan: false, forceFailureCount: 0, lastForceFailureReasonDesc: '', isTrivialPlan: false, isParallelPlan: false, compatibilityLevel: 160, countCompiles: 1, lastExecutionTime: '', executions: 10, metricValue: 5, avgDurationMs: 5, avgCpuMs: 2, avgLogicalReads: 10 }],
    intervals: []
  },
  script: { open: false, size: 0.28, autoSize: true, content: { state: 'idle' as const, message: '' } }
}

it('keeps the plan\'s height while the Script drawer opens, until either is resized', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = 'qs-lock-test'
  const baseDoc = { ...planDocument, documentId: docId }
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

it('keeps the plan\'s height over a tab switch with the Script drawer open, unless the page was resized meanwhile', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = 'qs-tab-switch'
  fixture.queryStore.seedDocument({ ...planDocument, documentId: docId })
  // happy-dom lays nothing out: the page and the plan have these heights.
  let page = 900
  const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight') ?? Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return this.matches('.qs-root') ? page : this.matches('.qs-plan-viewer-wrap') ? 360 : 0 } })
  onTestFinished(() => { Object.defineProperty(HTMLElement.prototype, 'clientHeight', real) })
  const height = (view: { readonly host: HTMLElement }) => view.host.querySelector<HTMLElement>('.qs-plan-viewer-wrap')!.style.minHeight

  const first = mount(QueryStoreDocument, { documentId: docId }, workbench)
  await first.render()
  await act(async () => { fixture.queryStore.toggleScriptDrawer(docId) })
  expect(height(first)).toBe('360px')
  await first.unmount()
  const back = mount(QueryStoreDocument, { documentId: docId }, workbench)
  await back.render()
  expect(height(back)).toBe('360px')
  await back.unmount()
  page = 700
  const resized = mount(QueryStoreDocument, { documentId: docId }, workbench)
  await resized.render()
  expect(height(resized)).toBe('')
})

it('puts the Tracked Queries search in its list\'s header', async () => {
  const { fixture, workbench } = themedWorkbench()
  fixture.connect(connectionInfo('c1'))
  const docId = fixture.queryStore.open('c1', 'AppData')
  fixture.queryStore.setView(docId, 'tracked')
  const view = mount(QueryStoreDocument, { documentId: docId }, workbench)
  await view.render()

  const toolbar = view.host.querySelector('.qs-toolbar')!
  const rankedHead = view.host.querySelector('.qs-ranked-pane .qs-pane-head')!
  expect(toolbar.querySelector('.qs-search-form')).toBeNull()
  expect(rankedHead.querySelector('.qs-search-form')).not.toBeNull()
  expect(rankedHead.querySelector('input[aria-label="Query ID or SQL Text"]')).not.toBeNull()
  expect([...rankedHead.querySelectorAll('button')].some(b => b.textContent === 'Find')).toBe(true)
})
