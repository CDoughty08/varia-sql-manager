// @vitest-environment happy-dom
import { act, createElement, useImperativeHandle, type Ref } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import PlanComparison from '../src/renderer/src/plans/PlanComparison'
import type { PlanNavigation, PlanViewerHandle, PlanViewerProps } from '../src/renderer/src/plans/PlanViewer'
import { openingFit, viewport, type Camera, type PlanCamera, type StatementArea } from '../src/renderer/src/plans/geometry'
import { PlanReservation } from '../src/renderer/src/plans/mounted-plans'
import { PlanPreparationCache } from '../src/renderer/src/plans/preparation'
import { PlanHistoryService } from '../src/renderer/src/plans/PlanHistoryService'
import { RetainedPlansService } from '../src/renderer/src/plans/RetainedPlansService'
import { comparePlans } from '../src/renderer/src/plans/comparison'
import type { PlanDocument, PlanStatement } from '../src/shared/plans'
const deferred = <T,>() => { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done }), resolve: (value: T) => resolve(value) } }

vi.mock('../src/renderer/src/grid/LocalGrid', () => ({ LocalGrid: ({ label }: { label: string }) => createElement('div', null, label) }))

const viewers = vi.hoisted(() => ({
  views: [] as PlanViewerProps['pairedView'][],
  navigation: [] as (PlanNavigation | undefined)[],
  scopes: [] as (string | undefined)[],
  cameras: [undefined, undefined] as [Camera | undefined, Camera | undefined],
  restored: [vi.fn<(camera: Camera) => void>(), vi.fn<(camera: Camera) => void>()] as [ReturnType<typeof vi.fn<(camera: Camera) => void>>, ReturnType<typeof vi.fn<(camera: Camera) => void>>],
  renders: [0, 0] as [number, number],
  graphs: [true, true] as [boolean, boolean],
  /** Each statement's place in its graph, by id. */
  areas: {} as Record<string, StatementArea>,
  opened: [] as number[]
}))
vi.mock('../src/renderer/src/plans/PlanViewer', () => ({ default: (props: { pairedView?: PlanViewerProps['pairedView']; navigation?: PlanNavigation; identity: string; scope?: string; controllerRef?: Ref<PlanViewerHandle> }) => {
  const index = props.identity.endsWith(':Left') ? 0 : 1
  viewers.views[index] = props.pairedView
  viewers.navigation[index] = props.navigation
  viewers.scopes[index] = props.scope
  viewers.renders[index]++
  useImperativeHandle(props.controllerRef, () => ({
    getCamera: () => viewers.cameras[index],
    setCamera: camera => { viewers.cameras[index] = camera },
    restoreCamera: camera => { viewers.cameras[index] = camera; viewers.restored[index](camera) },
    drawsGraph: () => viewers.graphs[index],
    statementArea: id => viewers.areas[id],
    openAgain: () => { viewers.opened.push(index) },
    getSelectedOperator: () => '',
    selectOperator: () => {}
  }), [index])
  return createElement('div', { 'aria-label': props.identity })
} }))

class MatchingWorker {
  static instances: MatchingWorker[] = []
  data?: { left: PlanStatement[]; right: PlanStatement[] }
  onmessage?: (event: { data: unknown }) => void
  onerror?: () => void
  terminated = false
  constructor() { MatchingWorker.instances.push(this) }
  postMessage(data: MatchingWorker['data']) { this.data = data }
  terminate() { this.terminated = true }
  complete() {
    const pairs = comparePlans(this.data!.left, this.data!.right).map(p => ({ ...p, left: p.left?.id, right: p.right?.id,
      operators: p.operators.map(op => ({ ...op, left: op.left?.id, right: op.right?.id })) }))
    this.onmessage?.({ data: { ok: true, pairs } })
  }
}
const model: PlanDocument = { version: '', build: '', notices: [], statements: [{ id: 's', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1, warnings: [], nodes: [
  { id: 'n', nodeId: '0', parentId: null, physicalOp: 'Scan', logicalOp: 'Get', object: 'T', estimatedRows: 1, estimatedCost: 1, actualRows: 0, cpuMs: 0, elapsedMs: 0, executions: 1, warnings: [], properties: [] }
] }] }
let root: Root, host: HTMLDivElement, cache: PlanPreparationCache, planHistory: PlanHistoryService, history: RetainedPlansService, parse: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn<() => void>>
const docState = { documents: [{ id: 'a', name: 'a.sqlplan', kind: 'sqlplan', dirty: false }, { id: 'b', name: 'b.sqlplan', kind: 'sqlplan', dirty: true }], busy: false, activeId: 'a' }
const click = (name: string) => act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === name)!.click())
const documents = { registerProvider: () => ({ dispose() {} }), getSnapshot: () => docState, subscribe: () => () => {},
  get: (id: string) => docState.documents.find(d => d.id === id), isFilling: () => false,
  getModel: (id: string) => ({ getValue: () => '<' + id + '/>', getValueLength: () => 4, getVersionId: () => 1 }) } as unknown as Workbench['documents']
const execute = vi.fn()
async function render(show = true, active = true) {
  const workbench = { retainedPlans: history, planPreparation: cache, planHistory, documents, commands: { execute } } as unknown as Workbench
  await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: show ? createElement(PlanComparison, { close, active }) : null })))
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  cache = new PlanPreparationCache(); history = new RetainedPlansService(); close = vi.fn()
  planHistory = new PlanHistoryService(documents, history, cache, vi.fn()); planHistory.beginComparison()
  MatchingWorker.instances = []; viewers.navigation = []; viewers.scopes = []
  viewers.cameras = [undefined, undefined]; viewers.renders = [0, 0]; viewers.graphs = [true, true]; viewers.areas = {}; viewers.opened = []
  viewers.restored[0].mockClear(); viewers.restored[1].mockClear()
  parse = vi.fn(async () => ({ ok: true, value: model }))
  Object.assign(window, { varia: { parsePlan: parse } })
  vi.stubGlobal('Worker', MatchingWorker)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); cache.dispose(); planHistory.dispose(); history.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('asks for two plans, then names each side without internal status codes or zero counts', async () => {
  await render()
  expect(host.querySelector('.empty-state-title')?.textContent).toBe('No comparison yet')
  expect(host.querySelector('.empty-state-detail')?.textContent).toBe('Choose two plans to compare.')
  expect(host.textContent).not.toContain('provenance')
  await click('Compare Selected Plans')
  const worker = MatchingWorker.instances[0]
  await act(async () => worker.onmessage!({ data: { ok: true, pairs: [
    { left: 'a:s', status: 'left-only', operators: [{ left: 'a:n', status: 'left-only' }] },
    { right: 'b:s', status: 'right-only', operators: [] }
  ] } }))
  expect(host.querySelector('.comparison-counts')?.textContent).toBe('1 unmatched operator')
  const options = [...host.querySelectorAll('.comparison-pair option')].map(option => option.textContent)
  expect(options[0]).toContain('Left plan only')
  expect(options[1]).toContain('Right plan only')
  await click('Pairing List')
  expect(host.querySelector('.comparison-pairing')?.textContent).toContain('Left plan only')
  expect(host.querySelector('.comparison-pairing')?.textContent).toContain('1 entry')
  const statement = host.querySelector<HTMLSelectElement>('[aria-label="Comparison Statement Pair"]')!
  await act(async () => { statement.value = '1'; statement.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(host.querySelector('.comparison-pairing')?.textContent).toContain('No operators')
  await act(async () => host.querySelector<HTMLButtonElement>('.comparison-input')!.click())
  expect(host.querySelector('[aria-label="Left input details"]')?.textContent).toContain('a.sqlplan · revision 1')
  expect(host.textContent).toContain('Unsaved edits included')
  expect(host.textContent).not.toMatch(/left-only|right-only|provenance|capture outcome/i)
})

it('links only conservative counterparts and camera events, supports independent views, and releases matching/scopes on close', async () => {
  await render(); await click('Compare Selected Plans')
  const worker = MatchingWorker.instances[0]
  await act(async () => worker.complete())
  expect(host.textContent).toContain('1 paired operator')
  await act(async () => viewers.navigation[0]!.select!('a:n'))
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['a:n', 'b:n'])
  const camera = { x: 20, y: -40, scale: 0.5 }
  const rendersBeforePan = [...viewers.renders]
  await act(async () => viewers.navigation[0]!.cameraChanged!(camera))
  // Linked camera forwarding calls restoreCamera imperatively on the opposite viewer with zero React re-renders.
  expect(viewers.restored[0]).not.toHaveBeenCalled()
  expect(viewers.restored[1]).toHaveBeenCalledExactlyOnceWith(camera)
  expect(viewers.renders).toEqual(rendersBeforePan)
  const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  await act(async () => checkbox.click())
  const independent = { x: 70, y: 80, scale: 1 }
  const rendersUnlinked = [...viewers.renders]
  await act(async () => viewers.navigation[1]!.cameraChanged!(independent))
  expect(viewers.restored[0]).not.toHaveBeenCalled()
  expect(viewers.restored[1]).toHaveBeenCalledTimes(1)
  expect(viewers.renders).toEqual(rendersUnlinked)
  await act(async () => checkbox.click())
  expect(viewers.restored[0]).toHaveBeenCalledExactlyOnceWith(independent)
  await click('Close Comparison'); expect(close).toHaveBeenCalledOnce()
  await render(false)
  expect(worker.terminated).toBe(true)
  expect(cache.stats.parsed.entries).toBe(0); expect(cache.stats.layouts.entries).toBe(0)
})

it('fits only the plan last fitted again when the panes are resized, and shows the same part of the other', async () => {
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  const changed = (side: number, camera: PlanCamera, resized?: true) => act(async () => { if (resized) viewers.navigation[side]!.cameraChanged!(camera, resized); else viewers.navigation[side]!.cameraChanged!(camera) })
  const fitted = { id: 'left:s', text: 'SELECT 1' }
  const forget = () => { viewers.restored[0].mockClear(); viewers.restored[1].mockClear() }
  // Statement 1 of the left plan is another statement on the right, so the right one gets the place without the mark.
  await changed(0, { x: 1, y: 2, scale: 0.5, fitted })
  expect(viewers.restored[1]).toHaveBeenCalledExactlyOnceWith({ x: 1, y: 2, scale: 0.5 })
  expect(viewers.cameras[1]).not.toHaveProperty('fitted')
  // Differences opens: whichever pane is resized last, both show the left plan's new fit.
  const left = { x: 3, y: 4, scale: 0.3 }
  for (const order of [[0, 1], [1, 0]]) {
    forget()
    for (const side of order) await changed(side, side === 0 ? { ...left, fitted } : { x: 9, y: 9, scale: 0.5 }, true)
    expect(viewers.restored[0]).not.toHaveBeenCalled()
    expect(viewers.cameras[1]).toEqual(left)
  }
  // The left plan shows its Statement SQL: with no graph to fit there, the right one keeps its own middle.
  forget()
  viewers.graphs[0] = false
  await changed(1, { x: 11, y: 12, scale: 0.3 }, true)
  expect(viewers.restored[1]).not.toHaveBeenCalled()
  // Its graph is back and fitted to the pane it now has.
  viewers.graphs[0] = true
  await changed(0, { ...left, fitted }, true)
  expect(viewers.restored[1]).toHaveBeenCalledExactlyOnceWith(left)
  // Moved by hand, neither is fitted: each pane keeps its own middle.
  await changed(1, { x: 5, y: 6, scale: 1 })
  expect(viewers.restored[0]).toHaveBeenCalledExactlyOnceWith({ x: 5, y: 6, scale: 1 })
  forget()
  await changed(0, { x: 7, y: 8, scale: 1 }, true)
  await changed(1, { x: 8, y: 9, scale: 1 }, true)
  expect(viewers.restored[0]).not.toHaveBeenCalled(); expect(viewers.restored[1]).not.toHaveBeenCalled()
  // Linking again follows the side the person moved last, not the one resized last.
  const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  await act(async () => checkbox.click())
  await changed(0, { x: 0, y: 0, scale: 2 }, true)
  await act(async () => checkbox.click())
  expect(viewers.restored[0]).toHaveBeenCalledExactlyOnceWith({ x: 8, y: 9, scale: 1 })
  expect(viewers.restored[1]).not.toHaveBeenCalled()
})

it('releases pending work when another tab takes over and rebuilds frozen inputs after both sources close', async () => {
  await render(); await click('Compare Selected Plans')
  const old = MatchingWorker.instances[0]
  await render(false)
  expect(old.terminated).toBe(true)
  expect(cache.stats.parsed.entries).toBe(0)
  const original = docState.documents
  docState.documents = []
  try {
    await render()
    expect(host.querySelectorAll('option')).toHaveLength(2)
    expect(host.querySelector('select')!.selectedOptions[0].textContent).toBe('Input unavailable')
    expect(Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Compare Selected Plans')!.disabled).toBe(true)
    await act(async () => old.complete())
    expect(host.textContent).not.toContain('1 paired operator')
    await act(async () => MatchingWorker.instances[1].complete())
    expect(host.textContent).toContain('1 paired operator')
    expect(parse.mock.calls.map(([xml]) => xml)).toEqual(['<a/>', '<b/>', '<a/>', '<b/>'])
    // A late change event for a source that is no longer available cannot clear a finished comparison.
    await act(async () => { host.querySelector('select')!.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(host.textContent).toContain('1 paired operator')
  } finally { docState.documents = original }
})

it('ignores a stale matching reply after swapping, and clears selection', async () => {
  await render(); await click('Compare Selected Plans')
  const old = MatchingWorker.instances[0]
  await click('Swap Plans')
  expect(old.terminated).toBe(true)
  const current = MatchingWorker.instances[1]
  await act(async () => old.complete())
  expect(host.textContent).not.toContain('1 paired operator')
  await act(async () => current.complete())
  await act(async () => viewers.navigation[0]!.select!('b:n'))
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['b:n', 'a:n'])
})

it('clears the other selection for an ambiguous operator instead of inventing a counterpart', async () => {
  parse.mockResolvedValue({ ok: true, value: { ...model, statements: [{ ...model.statements[0], nodes: [model.statements[0].nodes[0],
    { ...model.statements[0].nodes[0], id: 'repeat1', object: 'Repeated' }, { ...model.statements[0].nodes[0], id: 'repeat2', object: 'Repeated' }
  ] }] } })
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  expect(host.textContent).toContain('4 ambiguous operators')
  await act(async () => viewers.navigation[0]!.select!('a:n'))
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['a:n', 'b:n'])
  await act(async () => viewers.navigation[0]!.select!('a:repeat1'))
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['a:repeat1', ''])
})

it('cancels both pending readers when input selection changes, and prevents late parse results from restoring comparison caches', async () => {
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans')
  expect(parse).toHaveBeenCalledTimes(2)
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Left Plan"]')!
  await act(async () => { select.value = 'document:b'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(MatchingWorker.instances).toHaveLength(0)
  expect(cache.stats.parsed.entries).toBe(0)
  expect(host.textContent).not.toContain('Preparing comparison')
})

it('closing while unary parses are pending releases inputs and ignores later responses', async () => {
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans'); await render(false)
  planHistory.endComparison()
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(MatchingWorker.instances).toHaveLength(0); expect(cache.stats.parsed.entries).toBe(0)
})

it.each([true, false])('rejoins submitted parses across hide and show (component stays mounted: %s)', async mounted => {
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans')
  await render(mounted, false); await render(true, true)
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(parse).toHaveBeenCalledTimes(2)
  expect(MatchingWorker.instances).toHaveLength(1)
  await act(async () => MatchingWorker.instances[0].complete())
  expect(cache.stats.parsed.entries).toBe(2)
  await render(true, false)
  expect(cache.stats.parsed.entries).toBe(0)
})

it('releases both graphs in a minimized owner window and rematches the frozen pair on restore', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  try {
    await render(); await click('Compare Selected Plans')
    await act(async () => MatchingWorker.instances[0].complete())
    expect(cache.mounted.stats.nodes).toBe(2)
    hidden.mockReturnValue(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(cache.mounted.stats.nodes).toBe(0)
    expect(host.querySelector('[aria-label="Left plan view"]')).toBeNull()
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => MatchingWorker.instances[1].complete())
    expect(cache.mounted.stats.nodes).toBe(2)
  } finally { hidden.mockRestore() }
})

it('discards parses that settle while the comparison stays hidden', async () => {
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans')
  await render(true, false)
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(cache.stats.pending).toBe(0)
  expect(cache.stats.parsed.entries).toBe(0)
  expect(MatchingWorker.instances).toHaveLength(0)
})

it('reserves both sides before matching and preserves the frozen pair when a viewer takes its place', async () => {
  const other = new PlanReservation(cache.mounted)
  const full = () => [{ ...model.statements[0], nodes: Array(10_000).fill(model.statements[0].nodes[0]) }]
  const left = full(), right = full()
  other.active = true
  expect(other.reserve([left], [right])).toBe(true)
  await render()
  await click('Compare Selected Plans')
  expect(MatchingWorker.instances).toHaveLength(0)
  expect(cache.mounted.stats.nodes).toBe(20_000)
  expect(other.isPaused()).toBe(false)
  expect(host.querySelector('[role="status"]')?.textContent).toContain('Comparison paused to free memory. Choose Load comparison')
  expect(parse).toHaveBeenCalledTimes(2)
  await render(false); await render()
  await click('Swap Plans')
  expect(host.textContent).toContain('Load comparison')
  expect(parse).toHaveBeenCalledTimes(2)
  await click('Swap Plans')
  expect(parse).toHaveBeenCalledTimes(2)
  // In a short editor group the inputs are above the scrolled-down Load comparison button.
  const input = host.querySelector<HTMLSelectElement>('[aria-label="Left Plan"]')!
  const focus = vi.spyOn(input, 'focus')
  await click('Load comparison')
  expect(parse).toHaveBeenCalledTimes(4)
  expect(document.activeElement).toBe(input)
  expect(focus.mock.calls.at(-1)?.[0]?.preventScroll).not.toBe(true)
  expect(other.isPaused()).toBe(true)
  expect(cache.mounted.stats.nodes).toBe(2)
  const stale = MatchingWorker.instances[0].onmessage!
  await act(async () => { other.load(); other.reserve([left], [right]) })
  expect(MatchingWorker.instances[0].terminated).toBe(true)
  await act(async () => stale({ data: { ok: true, pairs: [] } }))
  expect(host.querySelector('[aria-label="Left plan view"]')).toBeNull()
  for (const side of ['Left', 'Right']) {
    const line = () => [...host.querySelectorAll<HTMLButtonElement>('.comparison-input')].find(button => button.textContent!.startsWith(side))!
    await act(async () => line().click())
    expect(host.querySelector(`[aria-label="Open Frozen XML (${side})"]`)).not.toBeNull()
    await act(async () => line().click())
  }
  await click('Load comparison')
  await act(async () => MatchingWorker.instances[1].complete())
  const views = [...viewers.views]
  expect(views[0]).not.toBe(views[1])
  views[0]!.current = { query: 'filter', selected: 'a:n', ranking: 'cpu', showSql: true, collapsed: ['a:n'] }
  const camera = { x: 81, y: 52, scale: 1.5 }
  await act(async () => { viewers.navigation[0]!.select!('a:n'); viewers.navigation[0]!.cameraChanged!(camera) })
  await act(async () => { other.load(); other.reserve([left], [right]) })
  await click('Load comparison')
  await act(async () => MatchingWorker.instances[2].complete())
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['a:n', 'b:n'])
  expect(viewers.navigation.map(n => n?.camera)).toEqual([camera, camera])
  expect(viewers.views[0]).toBe(views[0])
  expect(viewers.views[1]).toBe(views[1])
  await click('Swap Plans')
  await act(async () => MatchingWorker.instances[3].complete())
  expect(viewers.views[0]!.current).toBeUndefined()
  expect(viewers.views[1]!.current).toBeUndefined()
  await render(false)
  expect(cache.mounted.stats.viewers).toBe(0)
})

it('does not displace a visible peer on automatic show after hiding a requested load', async () => {
  const other = new PlanReservation(cache.mounted)
  const full = () => [{ ...model.statements[0], nodes: Array(10_000).fill(model.statements[0].nodes[0]) }]
  other.active = true
  other.reserve([full()], [full()])
  await render()
  await click('Compare Selected Plans')
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await click('Load comparison')
  await render(true, false)
  await act(async () => waiting.resolve({ ok: true, value: model }))
  await render()
  expect(other.isPaused()).toBe(false)
  expect(host.textContent).toContain('Load comparison')
  expect(MatchingWorker.instances).toHaveLength(0)
})

it('prepares a repeated comparison input once while rendering both sides', async () => {
  await render()
  const right = host.querySelector<HTMLSelectElement>('select[aria-label="Right Plan"]')!
  await act(async () => { right.value = 'document:a'; right.dispatchEvent(new Event('change', { bubbles: true })) })
  await click('Compare Selected Plans')
  expect(parse).toHaveBeenCalledExactlyOnceWith('<a/>')
  await act(async () => MatchingWorker.instances[0].complete())
  expect(viewers.navigation.every(Boolean)).toBe(true)
  expect(viewers.scopes).toHaveLength(2)
  expect(viewers.scopes[0]).toBe(viewers.scopes[1])
  expect(cache.mounted.stats).toMatchObject({ nodes: 1, layoutNodes: 2, viewers: 1 })
})

it('keeps shared viewer reads queued until a submitted comparison parse settles even after closing', async () => {
  const left = deferred<{ ok: true; value: PlanDocument }>(), right = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementationOnce(() => left.promise).mockImplementationOnce(() => right.promise)
  await render(); await click('Compare Selected Plans')
  expect(parse).toHaveBeenCalledTimes(2)
  const read = vi.fn(async () => '<viewer/>')
  const viewer = cache.load('viewer', [{ key: 'v', label: 'Viewer', read }],
    xml => window.varia.parsePlan(xml), new AbortController().signal)
  await render(false)
  expect(read).not.toHaveBeenCalled()
  expect(parse).toHaveBeenCalledTimes(2)
  await act(async () => left.resolve({ ok: true, value: model }))
  expect(read).toHaveBeenCalledOnce()
  expect(parse).toHaveBeenNthCalledWith(3, '<viewer/>')
  await viewer
  await act(async () => right.resolve({ ok: true, value: model }))
  expect(parse).toHaveBeenCalledTimes(3)
  expect(MatchingWorker.instances).toHaveLength(0)
  expect(cache.stats.parsed.entries).toBe(1)
})

it('swapping while loads are pending joins the two parses already in flight and matches only the new ordering', async () => {
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans'); await click('Swap Plans'); await click('Swap Plans'); await click('Swap Plans')
  expect(parse).toHaveBeenCalledTimes(2)
  expect(cache.stats.pending).toBe(2)
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(parse).toHaveBeenCalledTimes(2)
  expect(MatchingWorker.instances).toHaveLength(1)
  const worker = MatchingWorker.instances[0]
  expect(worker.data!.left[0].id).toBe('b:s'); expect(worker.data!.right[0].id).toBe('a:s')
  await act(async () => worker.complete())
  expect(cache.stats.parsed.entries).toBe(2)
})

it('bounds preparation time and releases scopes before late unary replies settle', async () => {
  vi.useFakeTimers()
  const waiting = deferred<{ ok: true; value: PlanDocument }>()
  parse.mockImplementation(() => waiting.promise)
  await render(); await click('Compare Selected Plans')
  await act(async () => vi.advanceTimersByTime(35_000))
  await render(false); await render()
  expect(host.textContent).toContain('exceeded 35 seconds')
  expect(parse).toHaveBeenCalledTimes(2)
  await act(async () => waiting.resolve({ ok: true, value: model }))
  expect(MatchingWorker.instances).toHaveLength(0); expect(cache.stats.parsed.entries).toBe(0)
})

it.each(['parser', 'worker'])('preserves a %s failure while hidden until the user retries', async source => {
  if (source === 'parser') parse.mockResolvedValueOnce({ ok: false, error: 'Plan exceeds the input limit.' })
  await render(); await click('Compare Selected Plans')
  if (source === 'worker') await act(async () => MatchingWorker.instances[0].onerror?.())
  const message = host.querySelector('[role="alert"]')?.textContent
  expect(message).toContain(source === 'parser' ? 'Plan exceeds' : 'comparison worker')
  expect(cache.mounted.stats.viewers).toBe(0)
  await render(false); await render()
  expect(host.querySelector('[role="alert"]')?.textContent).toEqual(message)
  expect(parse).toHaveBeenCalledTimes(2)
  expect(MatchingWorker.instances).toHaveLength(source === 'parser' ? 0 : 1)
  await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances.at(-1)!.complete())
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(host.textContent).toContain('1 paired operator')
})

it('keeps a matching failure through remount and swap, retrying only on Compare', async () => {
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].onmessage?.({ data: { ok: false, error: 'Previous matching failure' } }))
  for (const mounted of [true, false]) {
    await render(mounted, false); await render()
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Previous matching failure')
  }
  await click('Swap Plans')
  expect(host.textContent).toContain('Previous matching failure')
  expect(parse).toHaveBeenCalledTimes(2)
  expect(MatchingWorker.instances).toHaveLength(1)
  await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[1].complete())
  expect(host.textContent).not.toContain('Previous matching failure')
  expect(host.textContent).toContain('1 paired operator')
})

it('asks for an operator while none is chosen, instead of a table with no values, and keeps the statements\' table', async () => {
  parse.mockImplementation(async (xml: string) => ({ ok: true, value: xml.includes('b') ? { ...model, statements: [{ ...model.statements[0], nodes: [] }] } : model }))
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  await click('Differences')
  const details = () => host.querySelector('[aria-label="Plan differences"]')!, toggle = 'Statement estimates, parameters, memory grants and warnings'
  expect(details().querySelector('p')!.textContent).toBe('Select an operator in either view or in the pairing list.')
  for (const absent of ['Operator differences', 'Delta =', 'unavailable']) expect(details().textContent).not.toContain(absent)
  await click(toggle)
  expect(details().textContent).toContain('Statement differences')
  expect(details().textContent).toContain('Delta =')
  await click(toggle)
  // An operator without a counterpart still has a side to show.
  await act(async () => viewers.navigation[0]!.select!('a:n'))
  expect(details().textContent).toContain('Operator differences')
  expect(details().textContent).not.toContain('Select an operator')
})

it('keeps the inputs, the counts and the statement on one row, whose text does not come and go', async () => {
  await render(); await click('Compare Selected Plans')
  const row = () => host.querySelector('.comparison-provenance')!, counts = () => row().querySelector('[role="status"]')!
  expect(host.querySelectorAll('.comparison-controls:not(.comparison-pair)')).toHaveLength(1)
  expect(counts().textContent).toBe('Preparing comparison…')
  await act(async () => MatchingWorker.instances[0].complete())
  expect(counts().textContent).toContain('1 paired operator')
  // What is zero is left out, so there is room for how each capture ended.
  expect(counts().textContent).toBe('1 paired statement · 1 paired operator')
  expect(row().querySelectorAll('.comparison-input')).toHaveLength(2)
  expect(row().querySelector('[aria-label="Comparison Statement Pair"]')).not.toBeNull()
  expect(row().nextElementSibling!.className).toBe('comparison-viewers')
  // What the lines open follows the whole row, so Tab goes down the page and never back up.
  for (const line of row().querySelectorAll<HTMLButtonElement>('.comparison-input')) await act(async () => line.click())
  expect([...row().querySelectorAll('button, select')].map(control => control.getAttribute('aria-label') ?? control.textContent!.split(' · ')[0]))
    .toEqual(['Left', 'Right', 'Comparison Statement Pair', 'Open Frozen XML (Left)', 'Open Frozen XML (Right)'])
})

it('opens linked plans on the chosen pair in both, also one that only the side that follows has, until they are moved', async () => {
  const text = (id: string, sql: string, nodes = 1): PlanStatement => ({ ...model.statements[0], id, text: sql, nodes: nodes ? [{ ...model.statements[0].nodes[0], id: 'n' + id }] : [] })
  const plan = (...statements: PlanStatement[]) => ({ ok: true, value: { ...model, statements } })
  parse.mockImplementation(async (xml: string) => xml.includes('b') ? plan(text('0', 'SET NOCOUNT ON', 0), text('1', 'SELECT extra FROM dbo.Other'), text('2', 'SELECT 1')) : plan(text('0', 'SET NOCOUNT ON', 0), text('1', 'SELECT 1')))
  viewers.areas = { 'a:0': { x: 0, y: 0, width: 216, height: 43 }, 'b:0': { x: 0, y: 0, width: 216, height: 43 }, 'a:1': { x: 0, y: 60, width: 500, height: 100 }, 'b:1': { x: 0, y: 60, width: 400, height: 200 }, 'b:2': { x: 0, y: 280, width: 500, height: 100 } }
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  const target = () => viewers.navigation.map(navigation => navigation?.openingTarget?.())
  const list = () => host.querySelector<HTMLSelectElement>('[aria-label="Comparison Statement Pair"]')!
  const choose = (name: string) => act(async () => { list().value = [...list().options].find(option => option.text.includes(name))!.value; list().dispatchEvent(new Event('change', { bubbles: true })) })
  // SET has no operators. The next pair is at another height in each plan, and both places are in the view.
  expect(list().selectedOptions[0].text).toContain('SET NOCOUNT ON')
  expect(target()).toEqual([{ x: 0, y: 60, width: 500, height: 320 }, { x: 0, y: 60, width: 500, height: 320 }])
  const roots = [90, 306].map(y => ({ x: 12, y, width: 192, height: 66 }))
  viewers.areas['a:1'] = { ...viewers.areas['a:1'], width: 2_500, root: roots[0] }
  viewers.areas['b:2'] = { ...viewers.areas['b:2'], width: 25_000, root: roots[1] }
  for (const area of target()) {
    const camera = openingFit(area!, area, 640, 300)
    expect(camera.scale).toBeCloseTo(0.6)
    const visible = viewport(camera, 640, 300)
    for (const root of roots) {
      expect(root.x).toBeGreaterThanOrEqual(visible.x)
      expect(root.y).toBeGreaterThanOrEqual(visible.y)
      expect(root.y + root.height).toBeLessThanOrEqual(visible.y + visible.height)
    }
  }
  // When earlier statements push one root far below the other, centering their union would miss both.
  viewers.areas['b:2'] = { ...viewers.areas['b:2'], y: 1530, root: { ...roots[1], y: 1560 } }
  const anchor = target()[0]!
  const opening = openingFit(anchor, anchor, 640, 300)
  await act(async () => viewers.navigation[0]!.cameraChanged!({ ...opening, fitted: 'opening' }))
  expect(opening.y + (roots[0].y + 33) * opening.scale).toBeCloseTo(150)
  expect(viewers.cameras[1]!.y + (1560 + 33) * opening.scale).toBeCloseTo(150)
  viewers.opened = []
  // The other plan's graph can come later.
  await act(async () => viewers.navigation[1]!.layoutChanged!())
  expect(viewers.opened).toEqual([0])
  await choose('SELECT extra')
  expect(viewers.opened).toEqual([0, 0])
  expect(target()[0]).toEqual(viewers.areas['b:1'])
  // Behind its Statement SQL the plan that leads has no graph, so the other one does.
  viewers.graphs = [false, true]
  await choose('SELECT 1')
  expect(viewers.opened).toEqual([0, 0, 1])
  viewers.graphs = [true, true]
  // A clicked operator is in view already, and a plan moved by hand stays.
  await act(async () => viewers.navigation[1]!.select!('b:n1'))
  await act(async () => viewers.navigation[0]!.cameraChanged!({ x: 1, y: 2, scale: 0.5 }))
  await choose('SET NOCOUNT ON')
  expect(viewers.opened).toEqual([0, 0, 1])
  await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  expect(viewers.navigation.map(navigation => navigation?.openingTarget)).toEqual([undefined, undefined])
})

it('restores linked, differences, pairing, selected statement and operator and each side’s camera on return', async () => {
  const second = { ...model.statements[0], id: 's2', text: 'SELECT 2', nodes: [{ ...model.statements[0].nodes[0], id: 'n2' }] }
  parse.mockResolvedValue({ ok: true, value: { ...model, statements: [...model.statements, second] } })
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  const camera = { x: 3, y: 4, scale: 0.75 }
  await act(async () => viewers.navigation[0]!.select!('a:n2'))
  await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await click('Differences')
  await click('Statement estimates, parameters, memory grants and warnings')
  await click('Pairing List')
  await act(async () => host.querySelector<HTMLButtonElement>('.comparison-input')!.click())
  await act(async () => viewers.navigation[1]!.cameraChanged!(camera))
  await render(false); await render()
  await act(async () => MatchingWorker.instances[1].complete())
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)
  expect([...host.querySelectorAll('.comparison-input')].map(line => line.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
  expect(host.querySelector('[role="group"][aria-label="Left input details"]')).not.toBeNull()
  expect(host.textContent).toContain('Statement differences')
  expect(host.querySelector<HTMLSelectElement>('[aria-label="Comparison Statement Pair"]')!.value).toBe('1')
  expect(host.querySelector('[aria-label="Operator pairing list"] [aria-pressed="true"]')).not.toBeNull()
  expect([...host.querySelectorAll('button[aria-pressed="true"]')].map(button => button.textContent)).toEqual(expect.arrayContaining(['Differences', 'Pairing List']))
  expect(viewers.navigation.map(n => n?.camera)).toEqual([undefined, camera])
  expect(viewers.navigation.map(n => n?.selected)).toEqual(['a:n2', 'b:n2'])
})

it('swapping a finished comparison reuses both parsed inputs and their layouts, and reverses the sides', async () => {
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  expect(parse).toHaveBeenCalledTimes(2)
  const before = [...viewers.scopes] as string[]
  expect(new Set(before).size).toBe(2)
  cache.rememberLayout(before[0], 'topology', { nodes: [], edges: [] } as never, [])
  await click('Swap Plans')
  expect(MatchingWorker.instances[0].terminated).toBe(true)
  const worker = MatchingWorker.instances[1]
  expect(worker.data!.left[0].id).toBe('b:s'); expect(worker.data!.right[0].id).toBe('a:s')
  await act(async () => worker.complete())
  expect(parse).toHaveBeenCalledTimes(2)
  expect(viewers.scopes).toEqual([before[1], before[0]])
  expect(cache.layout(before[0], 'topology')).toBeDefined()
  expect(cache.stats.parsed.entries).toBe(2)
})

it('comparing again replaces the inputs: the previous preparations and layouts are released and both inputs parse afresh', async () => {
  await render(); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances[0].complete())
  const before = [...viewers.scopes] as string[]
  cache.rememberLayout(before[0], 'topology', { nodes: [], edges: [] } as never, [])
  await click('Swap Plans'); await click('Compare Selected Plans')
  await act(async () => MatchingWorker.instances.at(-1)!.complete())
  expect(parse).toHaveBeenCalledTimes(4)
  expect(cache.layout(before[0], 'topology')).toBeUndefined()
  expect(cache.stats.parsed.entries).toBe(2)
  expect(viewers.scopes.some(scope => before.includes(scope!))).toBe(false)
})

it('tells apart open documents that share a name before either is acquired', async () => {
  const original = docState.documents
  docState.documents = [{ id: 'a', name: 'query.sqlplan', kind: 'sqlplan', dirty: false, file: { path: 'C:\\plans\\before\\query.sqlplan' } },
    { id: 'b', name: 'query.sqlplan', kind: 'sqlplan', dirty: false, file: { path: 'C:\\plans\\after\\query.sqlplan' } }] as unknown as typeof original
  try {
    await render()
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Left Plan"]')!
    expect(Array.from(select.options, option => option.textContent)).toEqual(['Document · query.sqlplan · C:\\plans\\before', 'Document · query.sqlplan · C:\\plans\\after'])
    expect(select.getAttribute('aria-description')).toBe('C:\\plans\\before\\query.sqlplan')
    expect(select.options[1].title).toBe('C:\\plans\\after\\query.sqlplan')
  } finally { docState.documents = original }
})

it('says in words how the run behind each retained snapshot ended', async () => {
  for (const [status, startedAt] of [['cancelled', 1], ['completedWithErrors', 2]] as const) await history.capture(
    { executionId: status, tabId: 'a', name: 'query', connectionId: 'connection', database: 'master', sql: 'SELECT 1', startLine: 1, sqlScope: 'document', startedAt, includeActualPlan: false, includeLivePlan: false, estimateMode: 'session' },
    { status, endedAt: startedAt + 1 }, [{ key: status, label: 'Plan', captureType: 'actual', batchNumber: 1, iteration: 1, read: async () => ({ text: `<${status}/>`, truncated: false }) }])
  await render()
  for (const [side, status] of [['Left', 'cancelled'], ['Right', 'completedWithErrors']] as const) {
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${side} Plan"]`)!
    const entry = history.getSnapshot().entries.find(({ context }) => context.executionId === status)!
    await act(async () => { select.value = [...select.options].find(option => option.value.includes(entry.id))!.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  await click('Compare Selected Plans')
  const lines = [...host.querySelectorAll<HTMLButtonElement>('.comparison-input')]
  for (const line of lines) await act(async () => line.click())
  const sides = lines.map(line => host.ownerDocument.getElementById(line.getAttribute('aria-controls')!)!)
  expect(lines.map(line => line.textContent)).toEqual([expect.stringContaining(' · canceled'), expect.stringContaining(' · completed with errors')])
  expect(sides.map(side => side.querySelector('dd')!.textContent)).toEqual(['cancelled · canceled', 'completedWithErrors · completed with errors'])
})

it('opens a saved plan through the command, which puts the keyboard in it', async () => {
  await render()
  execute.mockClear()
  await click('Open Saved Plan…')
  expect(execute.mock.calls).toEqual([['file.open', undefined, 'toolbar']])
})
