// @vitest-environment happy-dom
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import PlanViewer, { type PlanViewerHandle, type PlanViewerProps } from '../src/renderer/src/plans/PlanViewer'
import { PlanReservation } from '../src/renderer/src/plans/mounted-plans'
import { PlanPreparationCache } from '../src/renderer/src/plans/preparation'
import { layoutPlans, type LayoutStatement } from '../src/renderer/src/plans/layout'
import type { QueryPlanState } from '../src/renderer/src/plans/QueryPlansService'
import { emptyLivePlan } from '../src/renderer/src/plans/live-model'
import type { PlanSource } from '../src/renderer/src/plans/sources'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { defaultSettings, type BooleanSettingKey } from '../src/shared/settings/catalog'
import type { PlanCamera } from '../src/renderer/src/plans/geometry'
import { planLimits, type PlanDocument } from '../src/shared/plans'
import { stylesheetRules } from './fixtures/css-rules'

const mocks = vi.hoisted(() => ({ canvas: vi.fn(), setLayout: vi.fn(), setFilter: vi.fn(), update: vi.fn(), dispose: vi.fn(), worker: vi.fn(), workerTerminate: vi.fn(), restore: vi.fn(), preferences: vi.fn(), openingTargetChanged: vi.fn(), openAgain: vi.fn(),
  viewerVisibility: undefined as ((visible: boolean) => void) | undefined, canvasVisibility: undefined as ((visible: boolean) => void) | undefined,
  covered: undefined as (() => void) | undefined, dismissHover: vi.fn(), select: vi.fn(),
  observe: undefined as ((visible: boolean, canvasVisible?: boolean) => void) | undefined }))
vi.mock('../src/renderer/src/plans/PlanCanvas', () => ({ PlanCanvas: class {
  constructor(options: unknown) { mocks.canvas(options) }
  dismissHover = mocks.dismissHover
  select = mocks.select; preferences = mocks.preferences; setFilter = mocks.setFilter; setLayout = mocks.setLayout; update = mocks.update; colors() {} dispose = mocks.dispose; restoreCamera = mocks.restore; openingTargetChanged = mocks.openingTargetChanged; openAgain = mocks.openAgain
} }))
vi.mock('../src/renderer/src/core/windows', () => ({
  coveredLayer: () => false,
  watchCovered: (_element: Element | null, covered: () => void) => { mocks.covered = _element ? covered : undefined; return { dispose() { mocks.covered = undefined } } },
  observeIntersection: (element: Element, callback: (entries: { isIntersecting: boolean }[]) => void) => {
    const field = element.getAttribute('aria-label') === 'Query plan canvas' ? 'canvasVisibility' : 'viewerVisibility'
    const changed = (visible: boolean) => callback([{ isIntersecting: visible }])
    mocks[field] = changed
    mocks.observe = (visible, canvasVisible = visible) => { mocks.viewerVisibility?.(visible); mocks.canvasVisibility?.(canvasVisible) }
    return { dispose() { if (mocks[field] === changed) mocks[field] = undefined } }
  }, observeResize: () => ({ dispose() {} }), windows: { onDidAdopt: () => ({ dispose() {} }) }
}))

const cache = new PlanPreparationCache(), host = document.createElement('div'), root = createRoot(host)
document.body.append(host)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let generation: ((value: number) => void) | undefined
const workbench = { menuTargets: { register() {} }, planPreparation: cache, theme: { getSnapshot: () => theme, subscribe: () => () => {} },
  settings: { getSnapshot: () => settings, subscribe: (listener: () => void) => { settingsListeners.add(listener); return () => settingsListeners.delete(listener) },
    toggle: (key: BooleanSettingKey) => { settings = { values: { ...settings.values, [key]: !settings.values[key] } }; for (const listener of settingsListeners) listener() } },
  resultClient: { backendGeneration: 1, onGeneration: (listener: typeof generation) => { generation = listener; return { dispose() {} } } } } as unknown as Workbench
const theme = { active: resolveBuiltin('dark') }
let settings = { values: { ...defaultSettings } }
const settingsListeners = new Set<() => void>()
const model: PlanDocument = { version: '', build: '', notices: [], statements: [{ id: 's', type: 'SELECT', text: '', estimatedCost: null, warnings: [], nodes: [
  { id: 'n', parentId: null, nodeId: '0', physicalOp: 'Scan', logicalOp: 'Scan', object: '', estimatedRows: 1, estimatedCost: null, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] }
] }] }
const parse = vi.fn(async () => ({ ok: true, value: model }))
Object.assign(window, { varia: { parsePlan: parse } })
const unpackWorker = (data: LayoutStatement[] | { id: number; statements: LayoutStatement[] }) =>
  Array.isArray(data) ? { id: undefined, statements: data } : data
const LayoutWorker = class {
  onmessage?: (event: { data: unknown }) => void
  constructor() { mocks.worker() }
  postMessage(data: LayoutStatement[] | { id: number; statements: LayoutStatement[] }) {
    const { id, statements } = unpackWorker(data)
    queueMicrotask(() => this.onmessage?.({ data: id === undefined ? { ok: true, layout: layoutPlans(statements) } : { id, ok: true, layout: layoutPlans(statements) } }))
  }
  terminate() { mocks.workerTerminate() }
}
vi.stubGlobal('Worker', LayoutWorker)
const input: PlanSource = { key: 'document', revision: 1, label: 'Plan', read: vi.fn(async () => '<ShowPlanXML/>') }
const controller = createRef<PlanViewerHandle>()
const selectedEvents: string[] = []
async function render(sources: PlanSource[] | null, visible = true, live?: QueryPlanState, props: Partial<PlanViewerProps> = {}) {
  await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: sources ? createElement(PlanViewer, { sources, identity: 'doc', scope: 'doc', visible, live, controllerRef: controller,
    onSelectionChanged: id => { selectedEvents.push(id); controller.current?.selectOperator(id) }, ...props }) : null })))
}
afterEach(async () => { await act(async () => root.unmount()); cache.dispose(); host.remove(); vi.unstubAllGlobals() })

it('does no hidden preparation, reuses parsed plans and layout on remount, and preserves incremental counters', async () => {
  await render([input], false)
  await act(async () => mocks.observe?.(true))
  expect(parse).not.toHaveBeenCalled()
  expect(mocks.worker).not.toHaveBeenCalled()
  expect(mocks.canvas).not.toHaveBeenCalled()
  await render([input])
  expect(parse).toHaveBeenCalledTimes(1)
  expect(mocks.worker).toHaveBeenCalledTimes(1)
  expect(mocks.canvas).toHaveBeenCalledTimes(1)
  expect(Array.from(host.querySelectorAll('button')).find(button => (button.getAttribute('aria-label') ?? button.textContent) === 'Statement SQL')!.disabled).toBe(true)
  const camera = { x: 25, y: 30, scale: 0.8 }
  await act(async () => mocks.canvas.mock.calls[0][0].cameraChanged(camera))
  expect(controller.current?.getCamera()).toEqual(camera)
  controller.current!.getCamera()!.x = 100
  expect(controller.current?.getCamera()?.x).toBe(25)
  // A host that keeps another plan in this one's place hears once the graph is on screen, not when it is only laid out.
  const ready = vi.fn()
  await render([input], true, undefined, { onReady: ready })
  expect(ready).not.toHaveBeenCalled()
  await act(async () => (mocks.canvas.mock.calls[0][0] as { drawn(): void }).drawn())
  expect(ready).toHaveBeenCalledTimes(1)
  // A GPU retry must recreate Pixi even when the layout cache returns the identical object.
  await act(async () => (mocks.canvas.mock.calls[0][0] as { failed(): void }).failed())
  await act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Retry plan viewer')!.click())
  expect(mocks.canvas).toHaveBeenCalledTimes(2)
  expect(parse).toHaveBeenCalledTimes(1)
  expect(mocks.worker).toHaveBeenCalledTimes(1)
  await render(null)
  await render([input])
  await act(async () => mocks.observe?.(true))
  expect(parse).toHaveBeenCalledTimes(1)
  expect(input.read).toHaveBeenCalledTimes(1)
  expect(mocks.canvas.mock.lastCall?.[0].camera).toEqual(camera)
  expect(mocks.worker).toHaveBeenCalledTimes(1)
  const next = { ...input, key: 'appended' }
  await render([input, next])
  expect(parse).toHaveBeenCalledTimes(2)
  expect(input.read).toHaveBeenCalledTimes(2) // same reader, called for the newly appended source only
  const workers = mocks.worker.mock.calls.length
  await render([input, next])
  expect(mocks.worker).toHaveBeenCalledTimes(workers)
  await render(null)
  const live: QueryPlanState = { queryId: 'query', running: true, note: '', model: { revision: 1, batch: 1, iteration: 1, counterIds: new Map(),
    statements: model.statements.map(s => ({ ...s, sourceKey: 'live' })) } }
  await render([], true, live)
  await act(async () => mocks.observe?.(true))
  const liveWorkers = mocks.worker.mock.calls.length, liveCanvases = mocks.canvas.mock.calls.length
  await render([], true, { ...live, model: { ...live.model, statements: live.model.statements.map(s => ({ ...s, nodes: s.nodes.map(n => ({ ...n, actualRows: 123 })) })) } })
  expect(mocks.worker).toHaveBeenCalledTimes(liveWorkers)
  expect(mocks.canvas).toHaveBeenCalledTimes(liveCanvases)
  expect(mocks.update.mock.lastCall?.[0][0].nodes[0].actualRows).toBe(123)
  await render(null)
  await render([input, next])
  await act(async () => mocks.observe?.(true))
  cache.clear()
  await act(async () => generation?.(2))
  expect(parse).toHaveBeenCalledTimes(4)
  await render(null)
  await render([{ ...input, revision: 2 }])
  await act(async () => mocks.observe?.(true))
  expect(parse).toHaveBeenCalledTimes(5)
  await render(null)
  cache.clear()
  const priorWorkers = mocks.worker.mock.calls.length, priorCanvases = mocks.canvas.mock.calls.length
  await render([input])
  await act(async () => mocks.observe?.(true, false))
  expect(parse).toHaveBeenCalledTimes(6)
  expect(host.querySelector('[role="treeitem"]')?.textContent).toContain('Scan')
  expect(mocks.worker).toHaveBeenCalledTimes(priorWorkers)
  expect(mocks.canvas).toHaveBeenCalledTimes(priorCanvases)
  await render(null)
  cache.clear()
  // A hidden input stays searchable and selecting it expands its ancestors. The projected layout
  // must still address the original model indices, including after Graph/XML-style unmounts.
  const nodes = model.statements[0].nodes
  nodes.push({ ...nodes[0], id: 'child', parentId: 'n', nodeId: '1', physicalOp: 'Hidden input' })
  await render([input])
  await act(async () => mocks.observe?.(true))
  await act(async () => host.querySelector<HTMLElement>('[role="treeitem"]')!.click())
  expect(controller.current?.getSelectedOperator()).toBe('document:n')
  expect(selectedEvents.filter(id => id === 'document:n')).toHaveLength(1)
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(button => (button.getAttribute('aria-label') ?? button.textContent) === text)!
  const canvasesBeforeCollapse = mocks.canvas.mock.calls.length
  await act(async () => button('Collapse Inputs').click())
  expect(mocks.canvas).toHaveBeenCalledTimes(canvasesBeforeCollapse)
  expect(mocks.setLayout.mock.lastCall?.[0].nodes).toHaveLength(1)
  expect(host.querySelector('[role="treeitem"]')?.getAttribute('aria-expanded')).toBe('false')
  await act(async () => Array.from(host.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(row => row.textContent?.includes('Hidden input'))!.click())
  expect(mocks.canvas).toHaveBeenCalledTimes(canvasesBeforeCollapse)
  expect(mocks.setLayout.mock.lastCall?.[0].nodes).toHaveLength(2)
  await act(async () => controller.current?.selectOperator('document:n'))
  expect(controller.current?.getSelectedOperator()).toBe('document:n')
  await act(async () => controller.current?.selectOperator('unavailable'))
  expect(controller.current?.getSelectedOperator()).toBe('document:n')
  await act(async () => controller.current?.selectOperator('document:child'))
  expect(host.querySelector('[role="treeitem"]')?.getAttribute('aria-expanded')).toBe('true')
  // A display:none outline reports zero scroll; reopening it must use the saved visible offset.
  const outlineTree = host.querySelector<HTMLElement>('[role="tree"]')!
  let actualScroll = 0
  Object.defineProperty(outlineTree, 'clientHeight', { get: () => settings.values['queryResults.plan.outline'] ? 16 : 0 })
  Object.defineProperty(outlineTree, 'scrollTop', { get: () => settings.values['queryResults.plan.outline'] ? actualScroll : 0, set: value => { actualScroll = value as number } })
  await act(async () => { outlineTree.scrollTop = 32; outlineTree.dispatchEvent(new Event('scroll', { bubbles: true })) })
  await act(async () => button('Outline').click())
  await act(async () => outlineTree.dispatchEvent(new Event('scroll', { bubbles: true })))
  await act(async () => button('Outline').click())
  expect(outlineTree.scrollTop).toBe(32)
  await act(async () => button('Collapse Inputs').click()) // leaf selection cannot collapse
  await act(async () => host.querySelector<HTMLElement>('[role="treeitem"]')!.click())
  await act(async () => button('Collapse Inputs').click())
  await render(null)
  await render([input])
  await act(async () => mocks.observe?.(true))
  expect(host.querySelector('[role="treeitem"]')?.getAttribute('aria-expanded')).toBe('false')
  expect(mocks.canvas.mock.lastCall?.[0].layout.nodes).toHaveLength(1)
  await render(null)
  nodes.pop(); cache.clear()
  // Frozen comparison inputs keep their host controls and annotations alongside the canvas UX.
  const comparisonNode = { ...nodes[0], id: 'comparison:n' }
  const prepared = { statements: [{ ...model.statements[0], id: 'comparison:s', sourceKey: 'document', nodes: [comparisonNode] }], notices: [] }
  const remoteCamera = { x: 80, y: -20, scale: 0.7 }, localCamera = { x: 10, y: 30, scale: 0.9 }
  const paired = { selected: comparisonNode.id, camera: remoteCamera, select: vi.fn(), cameraChanged: vi.fn() }
  const comparisonProps = { prepared, compact: true, transient: true, navigation: paired, marks: new Map([[comparisonNode.id, 'Properties changed']]) }
  const parseCount = parse.mock.calls.length
  await render([input], true, undefined, comparisonProps)
  await act(async () => mocks.observe?.(true))
  expect(parse).toHaveBeenCalledTimes(parseCount)
  expect(controller.current?.getSelectedOperator()).toBe(comparisonNode.id)
  expect(mocks.canvas.mock.lastCall?.[0].camera).toEqual(remoteCamera)
  expect(paired.select).not.toHaveBeenCalled()
  expect(paired.cameraChanged).not.toHaveBeenCalled()
  expect(host.querySelector('[role="treeitem"]')?.getAttribute('data-comparison-change')).toBe('true')
  expect(host.querySelector('[role="treeitem"]')?.textContent).toContain('Properties changed')
  expect(host.querySelector<HTMLElement>('[aria-label="Plan properties"]')?.hidden).toBe(true)
  const globalInspector = settings.values['queryResults.plan.properties']
  await act(async () => button('Properties').click())
  expect(host.querySelector<HTMLElement>('[aria-label="Plan properties"]')?.hidden).toBe(false)
  expect(settings.values['queryResults.plan.properties']).toBe(globalInspector)
  await act(async () => host.querySelector<HTMLElement>('[role="treeitem"]')!.click())
  expect(paired.select).toHaveBeenCalledExactlyOnceWith(comparisonNode.id)
  await act(async () => mocks.canvas.mock.lastCall?.[0].cameraChanged(localCamera))
  expect(paired.cameraChanged).toHaveBeenCalledExactlyOnceWith(localCamera)
  // A camera only the pane's size moved is kept and passed on as such.
  const moved = vi.fn(), resizedCamera = { x: 1, y: 2, scale: 0.4 }
  paired.cameraChanged.mockClear()
  await render([input], true, undefined, { ...comparisonProps, onCameraChanged: moved })
  await act(async () => mocks.canvas.mock.lastCall?.[0].cameraChanged(resizedCamera, true))
  expect(paired.cameraChanged).toHaveBeenCalledExactlyOnceWith(resizedCamera, true)
  expect(controller.current?.getCamera()).toEqual(resizedCamera)
  expect(moved).not.toHaveBeenCalled()
  await render([input], true, undefined, { ...comparisonProps, navigation: { ...paired, selected: '', camera: localCamera } })
  expect(controller.current?.getSelectedOperator()).toBe('')
  expect(mocks.restore).toHaveBeenLastCalledWith(localCamera)
  expect(paired.cameraChanged).toHaveBeenCalledTimes(1)
  // Imperative restoreCamera updates the canvas camera without firing cameraChanged.
  const syncedCamera = { x: 42, y: -15, scale: 1.25 }
  await act(async () => controller.current?.restoreCamera(syncedCamera))
  expect(mocks.restore).toHaveBeenLastCalledWith(syncedCamera)
  expect(controller.current?.getCamera()).toEqual(syncedCamera)
  expect(paired.cameraChanged).toHaveBeenCalledTimes(1)
  await render(null)
  cache.clear()
  vi.stubGlobal('Worker', class { constructor() { throw new Error('Worker creation refused') } })
  await render([input])
  await act(async () => mocks.observe?.(true))
  expect(host.textContent).toContain('Use the operator outline or open the XML source if available.')
  expect(host.querySelector('[role="treeitem"]')?.textContent).toContain('Scan')
})

it('preserves the WebGL canvas and avoids placeholder flash when live plans add new statement topologies', async () => {
  const localCache = new PlanPreparationCache()
  const localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  const localWorkbench = { ...workbench, planPreparation: localCache } as unknown as Workbench
  const pendingWorkers: { id?: number; statements: LayoutStatement[]; complete(): void }[] = []
  let createdWorkers = 0
  let terminatedWorkers = 0
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    constructor() { createdWorkers++ }
    postMessage(data: LayoutStatement[] | { id: number; statements: LayoutStatement[] }) {
      const { id, statements } = unpackWorker(data)
      pendingWorkers.push({ id, statements, complete: () => this.onmessage?.({ data: id === undefined ? { ok: true, layout: layoutPlans(statements) } : { id, ok: true, layout: layoutPlans(statements) } }) })
    }
    terminate() { terminatedWorkers++ }
  })
  mocks.canvas.mockClear(); mocks.setLayout.mockClear(); mocks.update.mockClear(); mocks.dispose.mockClear()
  const stmt1 = { ...model.statements[0], id: 'live:s1', sourceKey: 'live', nodes: [{ ...model.statements[0].nodes[0], id: 'live:s1:n0' }] }
  const stmt2 = { ...model.statements[0], id: 'live:s2', sourceKey: 'live', nodes: [{ ...model.statements[0].nodes[0], id: 'live:s2:n0', physicalOp: 'Index Seek' }] }
  const live1: QueryPlanState = { queryId: 'q-live', running: true, note: '', model: { revision: 1, batch: 1, iteration: 1, counterIds: new Map(), statements: [stmt1] } }
  const live2: QueryPlanState = { queryId: 'q-live', running: true, note: '', model: { revision: 2, batch: 1, iteration: 1, counterIds: new Map(), statements: [stmt1, stmt2] } }
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(PlanViewer, { sources: [], identity: 'live-doc', scope: 'live-doc', visible: true, live: live1 }) })))
    await act(async () => mocks.observe?.(true))
    // Before initial layout finishes, a live-only plan shows preparing state, never the empty query placeholder.
    expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('Preparing execution plans…')
    expect(pendingWorkers).toHaveLength(1)
    await act(async () => pendingWorkers[0].complete())
    expect(mocks.canvas).toHaveBeenCalledTimes(1)
    expect(mocks.dispose).not.toHaveBeenCalled()
    expect(localHost.querySelector('.plan-canvas-state')).toBeNull()

    // A second statement changes topology: while worker #2 runs, keep the existing canvas mounted without placeholder flash or mismatched update().
    mocks.update.mockClear()
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(PlanViewer, { sources: [], identity: 'live-doc', scope: 'live-doc', visible: true, live: live2 }) })))
    expect(pendingWorkers).toHaveLength(2)
    expect(mocks.dispose).not.toHaveBeenCalled()
    expect(mocks.canvas).toHaveBeenCalledTimes(1)
    expect(localHost.querySelector('.plan-canvas-state')).toBeNull()
    expect(mocks.update).not.toHaveBeenCalled()

    // Completing worker #2 swaps layout in place via setLayout without recreating PlanCanvas.
    await act(async () => pendingWorkers[1].complete())
    expect(mocks.dispose).not.toHaveBeenCalled()
    expect(mocks.canvas).toHaveBeenCalledTimes(1)
    expect(mocks.setLayout).toHaveBeenCalledTimes(1)
    expect(mocks.setLayout.mock.calls[0][0].nodes).toHaveLength(2)
    expect(mocks.setLayout.mock.calls[0][1]).toHaveLength(2)

    // After a GPU failure, a subsequent topology change must keep the fallback overlay and Retry button visible until Retry recreates PlanCanvas.
    await act(async () => (mocks.canvas.mock.calls[0][0] as { failed(): void }).failed())
    expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('GPU rendering is unavailable')
    const stmt3 = { ...model.statements[0], id: 'live:s3', sourceKey: 'live', nodes: [{ ...model.statements[0].nodes[0], id: 'live:s3:n0', physicalOp: 'Sort' }] }
    const live3: QueryPlanState = { queryId: 'q-live', running: true, note: '', model: { revision: 3, batch: 1, iteration: 1, counterIds: new Map(), statements: [stmt1, stmt2, stmt3] } }
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(PlanViewer, { sources: [], identity: 'live-doc', scope: 'live-doc', visible: true, live: live3 }) })))
    expect(pendingWorkers).toHaveLength(3)
    // H25: persistent layout worker is reused across all 3 live topology changes without terminating until unmount.
    expect(createdWorkers).toBe(1)
    expect(terminatedWorkers).toBe(0)
    await act(async () => pendingWorkers[2].complete())
    expect(mocks.canvas).toHaveBeenCalledTimes(1)
    expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('GPU rendering is unavailable')
    const retryButton = Array.from(localHost.querySelectorAll('button')).find(button => button.textContent === 'Retry plan viewer')
    expect(retryButton).toBeDefined()
    await act(async () => retryButton!.click())
    expect(mocks.canvas).toHaveBeenCalledTimes(2)
    expect(localHost.querySelector('.plan-canvas-state')).toBeNull()
  } finally {
    await act(async () => localRoot.unmount())
    expect(terminatedWorkers).toBe(1)
    localCache.dispose()
    localHost.remove()
  }
})

it.each(['visible', 'hidden', 'Statement SQL', 'finished', 'same topology', 'no capture'])('drops released live graphs and late layout replies (%s)', async view => {
  const localCache = new PlanPreparationCache()
  const localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  const localWorkbench = { ...workbench, planPreparation: localCache } as unknown as Workbench
  const pending: (() => void)[] = []
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id, statements }: { id: number; statements: LayoutStatement[] }) {
      // Keep the original callback to model a reply already queued when the live snapshot is released.
      const reply = this.onmessage!
      pending.push(() => reply({ data: { id, ok: true, layout: layoutPlans(statements) } }))
    }
    terminate = terminate
  })
  const statement = { ...model.statements[0], id: 'partial', text: 'select live_only', sourceKey: 'live', partial: true,
    nodes: [{ ...model.statements[0].nodes[0], id: 'partial:n', physicalOp: 'Live only' }] }
  const live: QueryPlanState = { queryId: 'q', running: true, note: '', model: { ...emptyLivePlan, statements: [statement] } }
  const released: QueryPlanState = { ...live, running: view !== 'finished', model: emptyLivePlan, released: true, note: 'Live snapshot released.' }
  let sources = view === 'no capture' ? [] : [input]
  const prepared = view === 'same topology' ? { notices: [], statements: [{ ...statement, sourceKey: 'document', partial: false,
    text: 'select actual', nodes: [{ ...statement.nodes[0], physicalOp: 'Scan' }] }] } : undefined
  const show = async (state: QueryPlanState, visible = true) => {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench,
      children: createElement(PlanViewer, { sources, identity: 'query:q', visible, live: state, prepared }) })))
  }
  const button = (name: string) => Array.from(localHost.querySelectorAll('button')).find(button => (button.getAttribute('aria-label') ?? button.textContent) === name)!
  mocks.canvas.mockClear(); mocks.dispose.mockClear(); mocks.setLayout.mockClear()
  try {
    await show(live)
    await act(async () => mocks.observe?.(true))
    await act(async () => pending[0]())
    expect(mocks.canvas).toHaveBeenCalledTimes(1)
    const second = { ...statement, id: 'other', nodes: [{ ...statement.nodes[0], id: 'other:n' }] }
    await show(view === 'finished' ? { ...live, running: false } : { ...live, model: { ...live.model, statements: [statement, second] } })
    expect(pending).toHaveLength(2)
    if (view === 'Statement SQL') {
      await act(async () => button(view).click())
      expect(localHost.querySelector('.plan-sql-view')?.textContent).toContain('select live_only')
      await act(async () => mocks.observe?.(true, false))
    } else if (view === 'hidden') await show(live, false)

    await show(released, view !== 'hidden')
    expect([...localHost.querySelectorAll('[role="status"]')].some(status => status.textContent?.includes(released.note))).toBe(true)
    // A chip in the toolbar holds the note, so nothing appears over the graph.
    expect(localHost.querySelector('.plan-tools > .scroll-strip-end .notices-chip')?.getAttribute('aria-label')).toBe('1 Plan Notice')
    // Without its word in a narrow toolbar, the icon tells it from the missing index chip's warning.
    expect(localHost.querySelector('.notices-chip [data-icon]')?.getAttribute('data-icon')).toBe('info')
    expect(localHost.querySelector<HTMLButtonElement>('button[aria-label="Fit Batch"]')!.disabled).toBe(!prepared)
    expect(button('Live').disabled).toBe(true)
    expect(localHost.textContent).not.toContain('select live_only')
    expect(mocks.dispose).toHaveBeenCalledTimes(1)
    expect(terminate).toHaveBeenCalledTimes(1)
    await act(async () => pending[1]())
    expect(mocks.setLayout).not.toHaveBeenCalled()
    expect(mocks.canvas).toHaveBeenCalledTimes(prepared ? 2 : 1)
    if (view === 'hidden') await show(released)
    if (view === 'Statement SQL') await act(async () => mocks.observe?.(true))
    if (!sources.length) {
      expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('actual plan')
      await show({ ...released, running: false })
      expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('No actual plan')
      expect(pending).toHaveLength(2)
      // Capture may finish independently after the query ends.
      sources = [input]
      await show({ ...released, running: false })
    }
    expect(button('Actual').getAttribute('aria-checked')).toBe('true')
    expect(localHost.querySelector('[role="treeitem"]')?.textContent).toContain('Scan')
    if (prepared) expect(pending).toHaveLength(2)
    else {
      expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('Preparing')
      expect(pending).toHaveLength(3)
      await act(async () => pending[2]())
    }
    expect(mocks.canvas).toHaveBeenCalledTimes(2)
    expect(mocks.canvas.mock.lastCall?.[0].statements.map((item: { sourceKey: string }) => item.sourceKey)).toEqual(['document'])
    expect(localHost.querySelector('.plan-canvas-state')).toBeNull()
  } finally {
    await act(async () => localRoot.unmount())
    localCache.dispose()
    localHost.remove()
  }
})

it.each(['captured SQL', 'captured SQL with operator', 'captured paused SQL', 'captured graph', 'focused live SQL', 'other query', 'inactive window', 'hidden viewer', 'hidden ancestor'])('preserves Statement SQL or returns focus locally on release (%s)', async scenario => {
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div'), elsewhere = document.createElement('button')
  document.body.append(localHost, elsewhere)
  const localRoot = createRoot(localHost)
  const localWorkbench = { ...workbench, planPreparation: localCache } as unknown as Workbench
  const captured = scenario.startsWith('captured')
  const graphOnly = scenario === 'captured graph'
  const selectOperator = graphOnly || scenario === 'captured paused SQL' || scenario === 'captured SQL with operator' || scenario === 'focused live SQL'
  const selection = createRef<PlanViewerHandle>()
  const first = { ...model.statements[0], sourceKey: input.key, sourceStatementIndex: 0, batchNumber: 1, queryHash: 'first', text: 'select first' }
  const second = { ...first, sourceStatementIndex: 1, queryHash: 'second', text: 'select second' }
  const prepared = { statements: [first, second], notices: [] }
  // The completed view pairs the second capture with a live statement under its temporary id.
  // Releasing the snapshot restores the original statement order and the capture's own id.
  const statement = { ...second, id: 'temporary', sourceKey: '', partial: true, text: captured ? '' : 'select live_only' }
  const live: QueryPlanState = { queryId: 'q', running: !captured, note: '', model: { ...emptyLivePlan, statements: [statement] } }
  const show = async (state: QueryPlanState, visible = true) => {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench,
      children: createElement(PlanViewer, { sources: [input], identity: 'query:q', visible, live: state, prepared, controllerRef: selection }) })))
  }
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(scenario !== 'inactive window')
  let replacements = 0
  const changes = new MutationObserver(records => { replacements += records.length })
  try {
    await show(live)
    await act(async () => mocks.observe?.(true, false))
    const release = () => show({ ...live, released: true, model: emptyLivePlan, note: 'Released.' }, scenario !== 'hidden viewer')
    const selectedOperator = () => localHost.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]')?.dataset.operator
    if (selectOperator) {
      await act(async () => localHost.querySelector<HTMLElement>('[role="treeitem"]')!.click())
      expect(selection.current?.getSelectedOperator()).toBeTruthy()
    }
    if (graphOnly) {
      await release()
      expect(localHost.querySelector<HTMLSelectElement>('[aria-label="Plan Statement"]')!.selectedOptions[0].textContent).toContain('select second')
      expect(selectedOperator()).toBeTruthy()
      expect(selection.current?.getSelectedOperator()).toBe(selectedOperator())
      return
    }
    await act(async () => Array.from(localHost.querySelectorAll('button')).find(button => (button.getAttribute('aria-label') ?? button.textContent) === 'Statement SQL')!.click())
    const sql = localHost.querySelector<HTMLElement>('.plan-sql-view pre')!
    const graph = localHost.querySelector<HTMLElement>('.plan-canvas')!
    const rects = [new DOMRect(0, 0, 300, 100)] as unknown as DOMRectList
    vi.spyOn(graph, 'getClientRects').mockReturnValue(rects)
    // An ancestor can hide before the visibility observer has delivered a change.
    vi.spyOn(sql.closest('section')!, 'getClientRects').mockReturnValue(scenario === 'hidden ancestor' ? [] as unknown as DOMRectList : rects)
    expect(sql.textContent).toBe(captured ? 'select second' : 'select live_only')
    if (scenario === 'captured paused SQL') {
      const other = new PlanReservation(localCache.mounted)
      const full = () => [{ ...first, nodes: Array(10_000).fill(first.nodes[0]) }]
      other.active = true
      expect(other.reserve([full()], [full()])).toBe(false)
      await act(async () => { other.load(); other.reserve([full()], [full()]) })
      await release()
      await act(async () => Array.from(localHost.querySelectorAll('button')).find(b => b.textContent === 'Load plan')!.click())
      await act(async () => mocks.observe?.(true, false))
      expect(localHost.querySelector('.plan-sql-view pre')?.textContent).toBe('select second')
      expect(selectedOperator()).toBeTruthy()
      expect(selection.current?.getSelectedOperator()).toBe(selectedOperator())
      return
    }
    await act(async () => (scenario === 'other query' ? elsewhere : sql).focus())
    if (captured) {
      const range = document.createRange()
      range.setStart(sql.firstChild!, 7)
      range.setEnd(sql.firstChild!, 13)
      document.getSelection()!.addRange(range)
      expect(document.getSelection()!.toString()).toBe('second')
      // A transient text replacement can collapse the selection in Chromium even when the final text agrees.
      changes.observe(sql, { characterData: true, childList: true, subtree: true })
    }
    await release()
    if (captured) {
      if (selectOperator) {
        expect(selectedOperator()).toBeTruthy()
        expect(selection.current?.getSelectedOperator()).toBe(selectedOperator())
      }
      expect(localHost.querySelector('.plan-sql-view pre')).toBe(sql)
      expect(sql.textContent).toBe('select second')
      expect(replacements + changes.takeRecords().length).toBe(0)
      expect(document.getSelection()!.toString()).toBe('second')
      expect(document.activeElement).toBe(sql)
    } else {
      expect(localHost.querySelector('.plan-sql-view')).toBeNull()
      if (selectOperator) expect(selection.current?.getSelectedOperator()).toBe('')
      if (scenario === 'focused live SQL') expect(document.activeElement).toBe(graph)
      else if (scenario === 'other query') expect(document.activeElement).toBe(elsewhere)
      else expect(localHost.contains(document.activeElement)).toBe(false)
    }
  } finally {
    changes.disconnect()
    if (captured) document.getSelection()?.removeAllRanges()
    focused.mockRestore()
    await act(async () => localRoot.unmount())
    localCache.dispose()
    localHost.remove()
    elsewhere.remove()
  }
})

it('warns in the toolbar when one of several plans could not be displayed', async () => {
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div'), localRoot = createRoot(localHost)
  document.body.append(localHost)
  const localWorkbench = { ...workbench, planPreparation: localCache } as unknown as Workbench
  const show = (...plans: string[]) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench,
    children: createElement(PlanViewer, { sources: plans.map(key => ({ key, label: key, read: async () => key })), identity: 'several', visible: true }) })))
  const chip = () => localHost.querySelector<HTMLElement>('.plan-tools > .scroll-strip-end .notices-chip')
  parse.mockImplementation((async (xml: string) => xml === 'Broken' ? { ok: false, error: 'Truncated plan.' }
    : { ok: true, value: xml === 'Remark' ? { ...model, notices: ['Some plan text was shortened.'] } : model }) as unknown as typeof parse)
  try {
    await show('Good', 'Broken', 'Remark')
    await act(async () => mocks.observe?.(true))
    await vi.waitFor(() => expect(chip()).not.toBeNull())
    expect([chip()!.getAttribute('aria-label'), chip()!.dataset.tone, chip()!.querySelector('[data-icon]')?.getAttribute('data-icon')]).toEqual(['2 Plan Notices, warning', 'warning', 'warning'])
    expect(localHost.querySelector('.plan-viewer > .visually-hidden')?.textContent).toBe('1 plan document could not be displayed. Broken: Truncated plan. Some plan text was shortened.')
    await show('Good', 'Remark')
    await vi.waitFor(() => expect(chip()?.getAttribute('aria-label')).toBe('1 Plan Notice'))
    expect(chip()!.dataset.tone).toBe('info')
  } finally {
    parse.mockImplementation(async () => ({ ok: true, value: model }))
    await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove()
  }
})

it('exposes estimated cost ranking, outline cost percentages, statement batch shares, and properties cost facts', async () => {
  const localCache = new PlanPreparationCache()
  const localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  const localWorkbench = { ...workbench, planPreparation: localCache } as unknown as Workbench
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage(data: LayoutStatement[] | { id: number; statements: LayoutStatement[] }) {
      const { id, statements } = unpackWorker(data)
      queueMicrotask(() => this.onmessage?.({ data: id === undefined ? { ok: true, layout: layoutPlans(statements) } : { id, ok: true, layout: layoutPlans(statements) } }))
    }
    terminate() {}
  })
  const prepared = {
    notices: [],
    statements: [
      {
        id: 's1', sourceKey: 'doc', text: 'SELECT * FROM dbo.Orders', type: 'SELECT', estimatedCost: 1.0, warnings: [],
        nodes: [
          { id: 's1:0', parentId: null, nodeId: '0', physicalOp: 'Nested Loops', logicalOp: 'Inner Join', object: '', estimatedRows: 100, estimatedCost: 1.0, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] },
          { id: 's1:1', parentId: 's1:0', nodeId: '1', physicalOp: 'Index Scan', logicalOp: 'Index Scan', object: 'dbo.Orders', estimatedRows: 100, estimatedCost: 0.8, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] }
        ]
      },
      {
        id: 's2', sourceKey: 'doc', text: 'SELECT * FROM dbo.Items', type: 'SELECT', estimatedCost: 3.0, warnings: [],
        nodes: [
          { id: 's2:0', parentId: null, nodeId: '0', physicalOp: 'Table Scan', logicalOp: 'Table Scan', object: 'dbo.Items', estimatedRows: 50, estimatedCost: 3.0, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] }
        ]
      }
    ]
  }
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(PlanViewer, { sources: [], identity: 'cost-doc', scope: 'cost-doc', visible: true, prepared }) })))
    await act(async () => mocks.observe?.(true))

    const statementOptions = Array.from(localHost.querySelectorAll<HTMLOptionElement>('[aria-label="Plan Statement"] option')).map(option => option.textContent)
    expect(statementOptions[0]).toContain('Est. 25% of batch')
    expect(statementOptions[1]).toContain('Est. 75% of batch')

    const rankingSelect = localHost.querySelector<HTMLSelectElement>('[aria-label="Operator Ranking"]')!
    expect(Array.from(rankingSelect.options).map(option => [option.value, option.textContent])).toContainEqual(['cost', 'Estimated cost · optimizer'])

    // Default plan order shows Nested Loops first, then Index Scan; both show Est. cost in outline.
    const planOrderRows = Array.from(localHost.querySelectorAll<HTMLElement>('[role="treeitem"]')).map(el => el.textContent)
    expect(planOrderRows[0]).toContain('Nested Loops')
    expect(planOrderRows[0]).toContain('Est. cost: 20%')
    expect(planOrderRows[1]).toContain('Index Scan')
    expect(planOrderRows[1]).toContain('Est. cost: 80%')

    // Switching to Estimated cost · optimizer ranks Index Scan (80%) above Nested Loops (20%).
    await act(async () => {
      rankingSelect.value = 'cost'
      rankingSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const costRows = Array.from(localHost.querySelectorAll<HTMLElement>('[role="treeitem"]')).map(el => el.textContent)
    expect(costRows[0]).toContain('Index Scan')
    expect(costRows[0]).toContain('Est. cost: 80%')
    expect(costRows[1]).toContain('Nested Loops')
    expect(costRows[1]).toContain('Est. cost: 20%')

    // A choice from the ranked outline is revealed even if the graph is temporarily off screen.
    await act(async () => mocks.observe?.(true, false))
    mocks.select.mockClear()
    await act(async () => localHost.querySelector<HTMLElement>('[role="treeitem"]')!.click())
    await act(async () => mocks.observe?.(true))
    expect(mocks.select).toHaveBeenCalledWith('s1:1', true)
    const inspectorText = localHost.querySelector('[aria-label="Plan properties"]')?.textContent ?? ''
    expect(inspectorText).toContain('Statement batch cost share · optimizer estimate25%')
    expect(inspectorText).toContain('Estimated operator cost · optimizer estimate80% (0.8)')

    // Hovering Index Scan mounts the real PlanHoverCard portal with optimizer-labelled operator cost.
    await act(async () => mocks.canvas.mock.lastCall?.[0].hover({ id: 's1:1', anchor: { x: 10, y: 10, width: 180, height: 66 } }))
    const hoverText = document.body.querySelector('.plan-hover-card')?.textContent ?? ''
    expect(hoverText).toContain('Estimated operator cost · optimizer80% (0.8)')
    // The card is drawn in the page's body: it goes when the other workspace covers the plan.
    expect(mocks.dismissHover).not.toHaveBeenCalled()
    mocks.covered!()
    expect(mocks.dismissHover).toHaveBeenCalledOnce()
    await act(async () => mocks.canvas.mock.lastCall?.[0].hover(undefined))
  } finally {
    await act(async () => localRoot.unmount())
    localCache.dispose()
    localHost.remove()
  }
})

it('H25/H26/M1: reuses layout worker across collapse/expand, isolates zoom label updates from PlanViewer re-renders, and highlights/clears filtered operators when outline collapses', async () => {
  const localCache = new PlanPreparationCache()
  const localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  let localSettings = { values: { ...defaultSettings, 'queryResults.plan.outline': true } }
  const localSettingListeners = new Set<() => void>()
  const localWorkbench = {
    ...workbench,
    planPreparation: localCache,
    settings: {
      getSnapshot: () => localSettings,
      subscribe: (listener: () => void) => { localSettingListeners.add(listener); return () => localSettingListeners.delete(listener) },
      toggle: (key: BooleanSettingKey) => {
        localSettings = { values: { ...localSettings.values, [key]: !localSettings.values[key] } }
        for (const listener of localSettingListeners) listener()
      }
    }
  } as unknown as Workbench

  let createdWorkers = 0
  let terminatedWorkers = 0
  let lastWorker: { onmessage: ((event: { data: unknown }) => void) | null } | undefined
  const posted: { id: number; statements: LayoutStatement[]; complete(): void }[] = []
  vi.stubGlobal('Worker', class {
    onmessage: ((event: { data: unknown }) => void) | null = null
    constructor() { createdWorkers++; lastWorker = this }
    postMessage(data: LayoutStatement[] | { id: number; statements: LayoutStatement[] }) {
      const { id = 0, statements } = unpackWorker(data)
      posted.push({ id, statements, complete: () => this.onmessage?.({ data: { id, ok: true, layout: layoutPlans(statements) } }) })
    }
    terminate() { terminatedWorkers++ }
  })

  const prepared = {
    notices: [],
    statements: [{
      id: 's1', sourceKey: 'doc', text: 'SELECT * FROM dbo.Orders', type: 'SELECT', estimatedCost: 1.0, warnings: [],
      nodes: [
        { id: 's1:0', parentId: null, nodeId: '0', physicalOp: 'Nested Loops', logicalOp: 'Inner Join', object: '', estimatedRows: 100, estimatedCost: 1.0, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] },
        { id: 's1:1', parentId: 's1:0', nodeId: '1', physicalOp: 'Index Seek', logicalOp: 'Index Seek', object: 'dbo.Orders', estimatedRows: 50, estimatedCost: 0.5, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: ['Implicit Conversion'], properties: [] },
        { id: 's1:2', parentId: 's1:0', nodeId: '2', physicalOp: 'Table Scan', logicalOp: 'Table Scan', object: 'dbo.Items', estimatedRows: 50, estimatedCost: 0.5, actualRows: null, elapsedMs: null, cpuMs: null, executions: null, warnings: [], properties: [] }
      ]
    }]
  }

  mocks.canvas.mockClear(); mocks.setFilter.mockClear(); mocks.setLayout.mockClear()
  let viewerRenders = 0
  const CountedViewer = (props: PlanViewerProps) => {
    viewerRenders++
    return createElement(PlanViewer, props)
  }
  const localController = createRef<PlanViewerHandle>()

  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(CountedViewer, { sources: [], identity: 'w3c-doc', scope: 'w3c-doc', visible: true, prepared, controllerRef: localController }) })))
    await act(async () => mocks.observe?.(true))
    expect(createdWorkers).toBe(1)
    expect(posted).toHaveLength(1)
    await act(async () => posted[0].complete())
    expect(mocks.canvas).toHaveBeenCalledTimes(1)

    // H26: rapid camera zoom ticks update the zoom button without re-rendering PlanViewer.
    const rendersBeforeZoom = viewerRenders
    const cameraChanged = mocks.canvas.mock.lastCall?.[0].cameraChanged as (camera: { x: number; y: number; scale: number }) => void
    const zoomButton = () => localHost.querySelector<HTMLButtonElement>('button[aria-label="Reset Zoom to 100%"]')!
    await act(async () => {
      cameraChanged({ x: 10, y: 20, scale: 1.25 })
      cameraChanged({ x: 12, y: 24, scale: 1.5 })
      cameraChanged({ x: 15, y: 30, scale: 2 })
    })
    expect(zoomButton().textContent).toBe('200%')
    expect(viewerRenders).toBe(rendersBeforeZoom)
    // Linked restoreCamera also updates the zoom button without re-rendering PlanViewer.
    await act(async () => localController.current?.restoreCamera({ x: 0, y: 0, scale: 0.75 }))
    expect(zoomButton().textContent).toBe('75%')
    expect(viewerRenders).toBe(rendersBeforeZoom)

    // M1 + P6: typing a search query debounces before passing matchedIds to PlanCanvas.setFilter.
    const searchInput = localHost.querySelector<HTMLInputElement>('input[aria-label="Find Plan Operators"]')!
    vi.useFakeTimers()
    try {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(searchInput, 'Seek')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
        searchInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => vi.advanceTimersByTimeAsync(150))
    } finally { vi.useRealTimers() }
    const lastFilter = mocks.setFilter.mock.lastCall?.[0] as ReadonlySet<string> | undefined
    expect(lastFilter).toBeDefined()
    expect([...lastFilter!]).toEqual(['s1:1'])
    // While Outline is open, the collapsed-outline filter pill is hidden.
    expect(localHost.querySelector('.plan-filter-pill')).toBeNull()

    // Collapsing Outline keeps graph filtering active and surfaces the compact filter pill + Clear control.
    const outlineBtn = Array.from(localHost.querySelectorAll('button')).find(btn => (btn.getAttribute('aria-label') ?? btn.textContent) === 'Outline')!
    await act(async () => outlineBtn.click())
    const pill = localHost.querySelector('.plan-filter-pill')!
    expect(pill).not.toBeNull()
    expect(pill.textContent).toContain('Filter: 1 match')
    // A narrow toolbar hides the word, not the name.
    expect(pill.querySelector('.plan-filter-pill-open')!.getAttribute('aria-label')).toBe('Filter: 1 match')
    expect([...(mocks.setFilter.mock.lastCall?.[0] as ReadonlySet<string>)]).toEqual(['s1:1'])

    // Clicking the filter pill label reopens Outline and moves focus to the Outline filter input instead of document.body.
    const pillOpenBtn = localHost.querySelector<HTMLButtonElement>('.plan-filter-pill-open')!
    await act(async () => { pillOpenBtn.focus(); pillOpenBtn.click() })
    expect(document.activeElement).toBe(localHost.querySelector('input[aria-label="Find Plan Operators"]'))

    // Collapsing Outline again and clicking Clear plan filter clears the query, hides the pill,
    // restores focus to the plan canvas (not document.body), and passes undefined to setFilter.
    await act(async () => outlineBtn.click())
    const clearBtn = localHost.querySelector<HTMLButtonElement>('button[aria-label="Clear Plan Filter"]')!
    await act(async () => { clearBtn.focus(); clearBtn.click() })
    expect(localHost.querySelector('.plan-filter-pill')).toBeNull()
    expect(document.activeElement).toBe(localHost.querySelector('.plan-canvas'))
    expect(mocks.setFilter.mock.lastCall?.[0]).toBeUndefined()

    // Collapse reuses the idle worker from the initial layout.
    await act(async () => localController.current?.selectOperator('s1:0'))
    const collapseBtn = Array.from(localHost.querySelectorAll('button')).find(btn => (btn.getAttribute('aria-label') ?? btn.textContent) === 'Collapse Inputs')!
    await act(async () => collapseBtn.click())
    expect(createdWorkers).toBe(1)
    expect(terminatedWorkers).toBe(0)
    expect(posted).toHaveLength(2)
    // Expand while collapse is still running. The cache hit cancels the busy worker immediately.
    const expandAllBtn = Array.from(localHost.querySelectorAll('button')).find(btn => (btn.getAttribute('aria-label') ?? btn.textContent) === 'Expand All')!
    await act(async () => expandAllBtn.click())
    expect(lastWorker?.onmessage).toBeNull()
    expect(terminatedWorkers).toBe(1)
    const setLayoutsBeforeStale = mocks.setLayout.mock.calls.length
    await act(async () => posted[1].complete())
    expect(mocks.setLayout).toHaveBeenCalledTimes(setLayoutsBeforeStale)
  } finally {
    await act(async () => localRoot.unmount())
    expect(terminatedWorkers).toBe(1)
    localCache.dispose()
    localHost.remove()
  }
})

it.each([false, true])('keeps a growing live sample admitted beside a peer (explicit load %s)', async requested => {
  const preparation = new PlanPreparationCache(), peer = new PlanReservation(preparation.mounted)
  const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost)
  const wb = { ...workbench, documents: { get: () => true }, planPreparation: preparation } as unknown as Workbench
  const original = model.statements[0], node = original.nodes[0]
  const render = async (count: number) => {
    const nodes = Array.from({ length: count }, (_, i) => ({ ...node, id: 'n' + i, nodeId: String(i), parentId: i ? 'n0' : null }))
    const live = { queryId: 'growing', running: true, note: '', model: { ...emptyLivePlan,
      statements: [{ ...original, nodes, id: 'partial', sourceKey: 'live', partial: true }] } }
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb,
      children: createElement(PlanViewer, { identity: 'growing', sources: [input], live }) })))
  }
  try {
    peer.active = true
    const claim = (n: number) => [{ ...original, nodes: Array(n).fill(node) }]
    if (requested) peer.reserve([claim(10_000)], [claim(10_000)])
    else peer.reserve([claim(10_000)], [claim(9_990)])
    await render(3)
    await act(async () => mocks.observe?.(true, false))
    if (requested) {
      await act(async () => { peer.reserve([claim(10_000)], [claim(9_990)]) })
      await act(async () => Array.from(localHost.querySelectorAll('button')).find(b => b.textContent === 'Load plan')!.click())
      await act(async () => mocks.observe?.(true, false))
    }
    expect(preparation.mounted.stats.viewers).toBe(2)
    await render(12)
    expect(peer.isPaused()).toBe(true)
    expect(localHost.textContent).not.toContain('Plan paused')
    expect(preparation.mounted.stats.nodes).toBe(13)
  } finally {
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
})

it('keeps a comparison\'s new fit when its inputs collapse, and follows the camera the host names next', async () => {
  const localHost = document.createElement('div'), localRoot = createRoot(localHost), content = { statements: [{ ...model.statements[0], id: 's', sourceKey: 'document',
    nodes: [model.statements[0].nodes[0], { ...model.statements[0].nodes[0], id: 'child', nodeId: '1', parentId: 'n' }] }], notices: [] }
  document.body.append(localHost)
  const local = createRef<PlanViewerHandle>(), cameraChanged = vi.fn(), preparation = new PlanPreparationCache()
  const localWorkbench = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const before = { x: 1, y: 2, scale: 0.4, fitted: 'batch' as const }, refit = { x: 5, y: 6, scale: 0.9, fitted: 'batch' as const }
  vi.stubGlobal('Worker', LayoutWorker)
  const show = (camera: PlanCamera) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: localWorkbench, children: createElement(PlanViewer, { sources: [], identity: 'compared', scope: 'compared', visible: true, transient: true,
    prepared: content, controllerRef: local, navigation: { selected: 'n', camera, select() {}, cameraChanged } }) })))
  try {
    await show(before)
    await act(async () => mocks.observe?.(true))
    await vi.waitFor(() => expect(mocks.canvas.mock.lastCall?.[0].camera).toEqual(before))
    mocks.restore.mockClear(); mocks.setLayout.mockClear()
    // The canvas fits the smaller graph, which the host hears without rendering.
    mocks.setLayout.mockImplementation(() => mocks.canvas.mock.lastCall?.[0].cameraChanged(refit, true))
    await act(async () => Array.from(localHost.querySelectorAll('button')).find(entry => entry.getAttribute('aria-label') === 'Collapse Inputs')!.click())
    await vi.waitFor(() => expect(mocks.setLayout).toHaveBeenCalledOnce())
    expect(cameraChanged).toHaveBeenCalledExactlyOnceWith(refit, true)
    expect(mocks.restore).not.toHaveBeenCalled()
    expect(local.current?.getCamera()).toEqual(refit)
    const next = { x: 7, y: 8, scale: 1 }
    await show(next)
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith(next)
    expect(local.current?.getCamera()).toEqual(next)
  } finally {
    mocks.setLayout.mockReset()
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
})

it('uses a single Load action for live plus actual and restores a finished query’s explicit Live choice', async () => {
  const preparation = new PlanPreparationCache(), localHost = document.body.appendChild(document.createElement('div'))
  const localRoot = createRoot(localHost), wb = { ...workbench, documents: { get: () => true }, retainedPlans: { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} }, planPreparation: preparation } as unknown as Workbench
  const replace = new PlanReservation(preparation.mounted)
  const original = model.statements[0], node = original.nodes[0]
  const left = [{ ...original, nodes: Array(10_000).fill(node) }]
  const right = [{ ...original, nodes: Array(9_999).fill(node) }]
  const live = { queryId: 'q', running: false, note: '', model: { ...emptyLivePlan, statements: [
    { ...original, id: 'partial', sourceKey: 'live', partial: true }
  ] } }
  const resumed = vi.fn(), paused = vi.fn(() => resumed)
  const button = (text: string) => Array.from(localHost.querySelectorAll('button')).find(b => (b.getAttribute('aria-label') ?? b.textContent) === text)!
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb,
      children: createElement(PlanViewer, { identity: 'q', sources: [input], live, history: true, onPause: paused }) })))
    await act(async () => mocks.observe?.(true, false))
    await act(async () => button('Live').click())
    expect(preparation.mounted.stats.nodes).toBe(2)
    replace.active = true
    expect(replace.reserve([left], [right])).toBe(false)
    await act(async () => { replace.load(); expect(replace.reserve([left], [right])).toBe(true) })
    expect(paused).toHaveBeenCalledOnce()
    expect(localHost.querySelector('[role="status"]')?.textContent).toContain('Plan paused to free memory. Choose Load plan')
    // Its toolbar is away, so Plan History is beside Load plan.
    expect(button('Plan history (0)').previousElementSibling).toBe(button('Load plan'))
    await act(async () => { button('Load plan').focus(); button('Load plan').click() })
    await act(async () => mocks.observe?.(true, false))
    expect(resumed).toHaveBeenCalledOnce()
    expect(replace.isPaused()).toBe(true)
    expect(button('Live').getAttribute('aria-checked')).toBe('true')
    expect(preparation.mounted.stats.nodes).toBe(2)
    expect(document.activeElement).toBe(button('Outline'))
  } finally {
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
})

it('drops a mismatched layout while hidden instead of showing it again until the worker responds', async () => {
  const preparation = new PlanPreparationCache(), localHost = document.body.appendChild(document.createElement('div'))
  const localRoot = createRoot(localHost), wb = { ...workbench, planPreparation: preparation } as Workbench
  const replies: (() => void)[] = []
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id, statements }: { id: number; statements: LayoutStatement[] }) {
      replies.push(() => this.onmessage?.({ data: { id, ok: true, layout: layoutPlans(statements) } }))
    }
    terminate() {}
  })
  const show = async (id: string) => {
    const prepared = { notices: [], statements: [{ ...model.statements[0], id, sourceKey: id }] }
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb,
      children: createElement(PlanViewer, { identity: 'doc', sources: [], prepared }) })))
  }
  try {
    mocks.canvas.mockClear()
    await show('first')
    await act(async () => mocks.observe?.(true))
    await act(async () => replies[0]())
    expect(mocks.canvas).toHaveBeenCalledOnce()
    await act(async () => mocks.observe?.(true, false))
    await show('second')
    await act(async () => mocks.observe?.(true))
    expect(mocks.canvas).toHaveBeenCalledOnce()
    await act(async () => replies[1]())
    expect(mocks.canvas.mock.calls[1][0].statements[0].id).toBe('second')
  } finally {
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
})

it('restores the user selection, camera and filters after yielding an active viewer, without replaying old XML navigation', async () => {
  const preparation = new PlanPreparationCache(), localHost = document.body.appendChild(document.createElement('div'))
  const localRoot = createRoot(localHost), wb = { ...workbench, planPreparation: preparation } as Workbench
  const local = createRef<PlanViewerHandle>(), replace = new PlanReservation(preparation.mounted)
  const replies: (() => void)[] = []
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    postMessage({ id, statements }: { id: number; statements: LayoutStatement[] }) {
      const answer = this.onmessage
      replies.push(() => answer?.({ data: { id, ok: true, layout: layoutPlans(statements) } }))
    }
    terminate() {}
  })
  const original = model.statements[0], node = original.nodes[0]
  const prepared = { notices: [], statements: [{ ...original, sourceKey: 's', sourceStatementIndex: 0,
    nodes: [node, { ...node, parentId: node.id, id: 'second', nodeId: '1' }] }] }
  const full = () => [{ ...original, nodes: Array(10_000).fill(node) }]
  const camera = { x: 51, y: 6, scale: 0.4 }
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb,
      children: createElement(PlanViewer, { identity: 'doc', sources: [], controllerRef: local, prepared,
        xmlNavigation: { statement: 0, operator: 0, nodeId: '0' } }) })))
    await act(async () => mocks.observe?.(true))
    expect(local.current!.getSelectedOperator()).toBe(node.id)
    await act(async () => {
      local.current!.selectOperator('second')
      local.current!.restoreCamera(camera)
      const ranking = localHost.querySelector<HTMLSelectElement>('[aria-label="Operator Ranking"]')!
      ranking.value = 'cpu'
      ranking.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(replies).toHaveLength(1)
    replace.active = true
    const left = full(), right = full()
    expect(replace.reserve([left], [right])).toBe(false)
    await act(async () => { replace.load(); expect(replace.reserve([left], [right])).toBe(true) })
    expect(local.current).toBeNull()
    await act(async () => replies[0]())
    expect(preparation.stats.layouts.entries).toBe(0)
    const load = Array.from(localHost.querySelectorAll('button')).find(button => button.textContent === 'Load plan')!
    await act(async () => load.click())
    await act(async () => mocks.observe?.(true))
    expect(replace.isPaused()).toBe(true)
    expect(replies).toHaveLength(2)
    await act(async () => replies[1]())
    expect(local.current!.getSelectedOperator()).toBe('second')
    expect(local.current!.getCamera()).toEqual(camera)
    expect(localHost.querySelector<HTMLSelectElement>('[aria-label="Operator Ranking"]')!.value).toBe('cpu')
    expect(preparation.mounted.stats.nodes).toBe(2)
  } finally {
    await act(async () => localRoot.unmount())
    expect(preparation.mounted.stats.viewers).toBe(0)
    preparation.dispose()
    localHost.remove()
  }
})

it('retires only the hidden viewer’s warm worker before unmount and reuses its cached layout on return', async () => {
  const preparation = new PlanPreparationCache(), localHost = document.body.appendChild(document.createElement('div'))
  const localRoot = createRoot(localHost), wb = { ...workbench, planPreparation: preparation } as Workbench
  const replies: (() => void)[] = [], stopped: number[] = []
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    index = replies.length
    postMessage({ id, statements }: { id: number; statements: LayoutStatement[] }) {
      replies.push(() => this.onmessage?.({ data: { id, ok: true, layout: layoutPlans(statements) } }))
    }
    terminate() { stopped.push(this.index) }
  })
  const prepared = { statements: [{ ...model.statements[0], sourceKey: 's' }], notices: [] }
  const show = async (first: boolean, second: boolean) => {
    const children = [createElement(PlanViewer, { key: 'a', identity: 'a', sources: [], prepared, visible: first })]
    if (second) children.push(createElement(PlanViewer, { key: 'b', identity: 'b', sources: [], prepared }))
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children })))
  }
  try {
    await show(true, false)
    await act(async () => mocks.observe?.(true))
    await show(true, true)
    await act(async () => mocks.observe?.(true))
    expect(replies).toHaveLength(2)
    await act(async () => replies.forEach(reply => reply()))
    expect(preparation.stats.layouts.entries).toBe(2)
    expect(stopped).toEqual([])
    await show(false, true)
    expect(stopped).toEqual([0])
    await show(true, true)
    expect(replies).toHaveLength(2)
    await act(async () => mocks.observe?.(true, false))
    expect(stopped).toEqual([0, 1])
  } finally {
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
})

it.each([4, 16])('bounds layout workers across %i simultaneous viewers and ignores a cancelled reply', async viewers => {
  const preparation = new PlanPreparationCache(), localHost = document.body.appendChild(document.createElement('div'))
  const localRoot = createRoot(localHost), wb = { ...workbench, planPreparation: preparation } as Workbench
  const replies: (() => void)[] = []
  let alive = 0, peakWorkers = 0, peakPosted = 0
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: unknown }) => void
    stopped = false
    constructor() { peakWorkers = Math.max(peakWorkers, ++alive) }
    postMessage(data: Parameters<typeof unpackWorker>[0]) {
      const { id, statements } = unpackWorker(data), deliver = this.onmessage
      // Even a callback already captured before cancellation must be harmless.
      replies.push(() => deliver?.({ data: { id, ok: true, layout: layoutPlans(statements) } }))
      peakPosted = Math.max(peakPosted, replies.length)
    }
    terminate() { if (!this.stopped) { this.stopped = true; alive-- } }
  })
  const show = async (first: number, count: number) => {
    const plans = Array.from({ length: count }, (_, i) => {
      const key = 'plan-' + (first + i), node = { ...model.statements[0].nodes[0], id: key + ':n' }
      const prepared = { statements: [{ ...model.statements[0], id: key, sourceKey: key, nodes: [node] }], notices: [] }
      return createElement(PlanViewer, { key, identity: key, sources: [], prepared })
    })
    // The intersection mock exposes the latest mount. Make each visible without answering any worker yet.
    for (let n = 1; n <= count; n++) {
      await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: plans.slice(0, n) })))
      await act(async () => mocks.observe?.(true))
    }
  }
  mocks.canvas.mockClear()
  try {
    for (let first = 0; first < 16; first += viewers) {
      await show(first, viewers)
      for (let i = 0; i < viewers; i++) {
        expect(replies.length).toBeGreaterThan(0)
        await act(async () => replies.pop()!())
      }
      expect(replies).toHaveLength(0)
    }
    const drawn = mocks.canvas.mock.calls.map(([options]) => [options.statements[0].id, options.layout.nodes[0].id])
    expect(drawn.sort()).toEqual(Array.from({ length: 16 }, (_, i) => ['plan-' + i, 'plan-' + i + ':n']).sort())

    await show(16, 1)
    expect(replies).toHaveLength(1)
    await act(async () => localRoot.render(null))
    const retained = preparation.stats.layouts.entries
    await act(async () => replies.pop()!())
    expect(preparation.stats.layouts.entries).toBe(retained)
    expect(mocks.canvas).toHaveBeenCalledTimes(16)
  } finally {
    await act(async () => localRoot.unmount())
    preparation.dispose()
    localHost.remove()
  }
  expect({ peakWorkers, peakPosted, alive }).toEqual({ peakWorkers: 2, peakPosted: 2, alive: 0 })
})

it('names every icon button of its one-row toolbar, and offers only what the shown view can use', async () => {
  vi.stubGlobal('Worker', LayoutWorker)
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  const [scan] = model.statements[0].nodes
  const statement = { ...model.statements[0], sourceKey: input.key, text: 'select 1', nodes: [scan, { ...scan, id: 'n1', parentId: scan.id, nodeId: '1' }] }
  const button = (name: string) => localHost.querySelector<HTMLButtonElement>(`.plan-tools button[aria-label="${name}"]`)
  const viewer = createRef<PlanViewerHandle>()
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: { ...workbench, planPreparation: localCache } as unknown as Workbench,
      children: createElement(PlanViewer, { sources: [input], identity: 'tools', controllerRef: viewer, prepared: { statements: [statement], notices: [] } }) })))
    await act(async () => mocks.observe?.(true))
    expect(localHost.querySelector('.plan-tools')?.getAttribute('aria-label')).toBe('Plan navigation')
    const graphTools = ['Minimap', 'Row Flow', 'Collapse Inputs', 'Expand All', 'Fit Statement', 'Fit Batch', 'Zoom In', 'Zoom Out']
    for (const name of [...graphTools, 'Outline', 'Properties', 'Statement SQL']) {
      expect(button(name), name).not.toBeNull()
      expect(button(name)!.title, name).toContain(name)
    }
    // Not "1 statements".
    expect(localHost.querySelector('.plan-tools-count')?.textContent).toMatch(/^1 statement\b(?!s)/)
    // The collapse button is named for what it does next.
    const usable = () => [...graphTools, 'Expand Inputs'].filter(name => button(name)?.disabled === false)
    const withLayout = ['Minimap', 'Row Flow', 'Collapse Inputs', 'Fit Statement', 'Fit Batch', 'Zoom In', 'Zoom Out']
    await act(async () => localHost.querySelector<HTMLElement>('[role="treeitem"]')!.click())
    await vi.waitFor(() => expect(usable()).toEqual(withLayout))
    // A comparison asks whether there is a graph to fit.
    await vi.waitFor(() => expect(viewer.current!.drawsGraph()).toBe(true))
    await act(async () => button('Collapse Inputs')!.click())
    const collapsed = ['Minimap', 'Row Flow', 'Expand All', 'Fit Statement', 'Fit Batch', 'Zoom In', 'Zoom Out', 'Expand Inputs']
    expect(usable()).toEqual(collapsed)
    // It turns itself off, which would drop the focus on the page and leave F5 to nobody.
    button('Expand All')!.focus()
    await act(async () => button('Expand All')!.click())
    expect(button('Expand All')!.disabled).toBe(true)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Query plan canvas')
    button('Collapse Inputs')!.focus()
    await act(async () => button('Collapse Inputs')!.click())
    expect(document.activeElement).toBe(button('Expand Inputs'))
    // High contrast hides the graph, which then takes no focus: the outline has it, or its button while the outline is closed.
    const hidden = vi.spyOn(localHost.querySelector<HTMLElement>('.plan-canvas')!, 'focus').mockImplementation(() => {})
    const expandAll = async () => { button('Expand All')!.focus(); await act(async () => button('Expand All')!.click()) }
    await expandAll()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Plan operators')
    await act(async () => button('Outline')!.click())
    await act(async () => button('Collapse Inputs')!.click())
    await expandAll()
    expect(document.activeElement).toBe(button('Outline'))
    hidden.mockRestore()
    await act(async () => button('Outline')!.click())
    await act(async () => button('Collapse Inputs')!.click())
    await act(async () => button('Statement SQL')!.click())
    expect(usable()).toEqual([])
    expect(button('Outline')!.disabled).toBe(false)
    expect(viewer.current!.drawsGraph()).toBe(false)
    // Clearing the filter pill, which goes with it, cannot give the focus to the graph under Statement SQL.
    await act(async () => localHost.querySelector<HTMLInputElement>('.plan-warning-filter input')!.click())
    await act(async () => button('Outline')!.click())
    const clear = localHost.querySelector<HTMLButtonElement>('.plan-filter-pill-clear')!
    await act(async () => { clear.focus(); clear.click() })
    expect(localHost.querySelector('.plan-filter-pill')).toBeNull()
    expect(document.activeElement).toBe(button('Outline'))
    await act(async () => button('Outline')!.click())
    await act(async () => button('Statement SQL')!.click())
    await vi.waitFor(() => expect(viewer.current!.drawsGraph()).toBe(true))
    expect(usable()).toEqual(collapsed)
    await act(async () => (mocks.canvas.mock.lastCall![0] as { failed(): void }).failed())
    expect(viewer.current!.drawsGraph()).toBe(false)
    await act(async () => Array.from(localHost.querySelectorAll('button')).find(entry => entry.textContent === 'Retry plan viewer')!.click())
    await vi.waitFor(() => expect(viewer.current!.drawsGraph()).toBe(true))
  } finally { await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove() }
})

it('says at the Minimap button why the minimap is hidden, and keeps the focus when it goes', async () => {
  vi.stubGlobal('Worker', LayoutWorker)
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost), tool = () => localHost.querySelector<HTMLButtonElement>('.plan-tools button[aria-label="Minimap"]')!
  const control = () => localHost.querySelector<HTMLButtonElement>('[aria-label="Plan Minimap"]')
  mocks.canvas.mockClear()
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: { ...workbench, planPreparation: localCache } as unknown as Workbench,
      children: createElement(PlanViewer, { sources: [], identity: 'minimap', prepared: { statements: [{ ...model.statements[0], sourceKey: input.key, text: 'select 1' }], notices: [] } }) })))
    await act(async () => mocks.observe?.(true))
    await vi.waitFor(() => expect(mocks.canvas).toHaveBeenCalled())
    const options = mocks.canvas.mock.lastCall![0] as { minimapChanged(state: string): void; minimapInUse(): boolean }
    const drawn = (state: string) => act(async () => options.minimapChanged(state))
    await drawn('whole')
    expect(control()).toBeNull()
    expect([tool().disabled, tool().title]).toEqual([false, 'Minimap: shows when part of the plan is out of view'])
    await drawn('shown')
    expect([tool().disabled, tool().title]).toEqual([false, 'Minimap'])
    expect(options.minimapInUse()).toBe(false)
    control()!.focus()
    expect(options.minimapInUse()).toBe(true)
    await drawn('small')
    expect(control()).toBeNull()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Query plan canvas')
    // Off, but the setting is kept for a larger graph.
    expect([tool().disabled, tool().title, tool().getAttribute('aria-description')]).toEqual([true, 'Minimap: the graph is too small to show it', 'the graph is too small to show it'])
    expect([tool().getAttribute('aria-pressed'), settings.values['queryResults.plan.minimap']]).toEqual(['true', true])
    await drawn('shown')
    expect(tool().disabled).toBe(false)
    tool().focus()
    await drawn('small')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Query plan canvas')
    await drawn('shown')
    // Leaving the minimap draws again, so it can go when the whole plan is in view.
    mocks.preferences.mockClear()
    control()!.focus(); await act(async () => control()!.blur())
    expect(mocks.preferences).toHaveBeenCalledOnce()
  } finally { await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove() }
})

it('says why a live plan has nothing to draw yet in the graph\'s place, not in a notice', async () => {
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost), note = 'Waiting for the first operator.'
  const show = (statements: typeof emptyLivePlan.statements, sources: PlanSource[] = []) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: { ...workbench, planPreparation: localCache } as unknown as Workbench,
    children: createElement(PlanViewer, { sources, identity: 'query:waiting', live: { queryId: 'q', running: true, note, model: { ...emptyLivePlan, statements } } }) })))
  try {
    await show([])
    expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain(note)
    expect(localHost.querySelector('.plan-viewer > .visually-hidden')?.textContent).toBe(note)
    expect(localHost.querySelector('.notices-chip')).toBeNull()
    // High contrast hides the graph for the outline, but not this message, which is nowhere else on the screen.
    const hidden = stylesheetRules().filter(rule => rule.at.join() === '@media (forced-colors: active)' && rule.selector.startsWith('.plan-canvas-shell')
      && rule.declarations.some(({ property, value }) => property === 'display' && value === 'none'))
    expect(hidden).toHaveLength(1)
    // happy-dom keeps an element's first :has() answer, so each state is matched on its own copy.
    const hides = () => (localHost.querySelector('.plan-canvas-shell')!.cloneNode(true) as Element).matches(hidden[0].selector)
    expect(hides()).toBe(false)
    await show([{ ...model.statements[0], sourceKey: 'live', partial: true }] as unknown as typeof emptyLivePlan.statements)
    expect(localHost.querySelector('.notices-chip')?.getAttribute('aria-label')).toBe('1 Plan Notice')
    expect(hides()).toBe(true)
    // A captured plan that has a message of its own keeps the graph's place, so the live note stays a notice.
    parse.mockResolvedValueOnce({ ok: true, value: { ...model, statements: [] } })
    await show([], [{ ...input, key: 'no-statements', read: async () => '<ShowPlanXML />' }])
    await act(async () => mocks.observe?.(true))
    await vi.waitFor(() => expect(localHost.querySelector('.plan-canvas-state')?.textContent).toContain('no statements to display'))
    expect(localHost.querySelector('.notices-chip')?.getAttribute('aria-label')).toBe('1 Plan Notice')
  } finally { await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove() }
})

it('warns beside live operators when sampling or the captured plan failed or snapshots were left out, and only then', async () => {
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost), partial = { ...model.statements[0], sourceKey: 'live', partial: true }
  const show = (live: Partial<QueryPlanState>, sources: PlanSource[] = [], statements = [partial]) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: { ...workbench, planPreparation: localCache } as unknown as Workbench,
    children: createElement(PlanViewer, { sources, identity: 'query:tone', live: { queryId: 'q', running: true, note: 'Live statistics are partial.', model: { ...emptyLivePlan, statements }, ...live } }) })))
  const tone = () => localHost.querySelector<HTMLElement>('.notices-chip')?.dataset.tone
  try {
    await show({})
    await act(async () => mocks.observe?.(true))
    expect(tone()).toBe('info')
    await show({ issue: 'Sampling failed.', note: 'Sampling failed.' })
    expect(tone()).toBe('warning')
    await show({ issue: 'Sampling failed.', note: 'The live plan was released.', released: true })
    expect(tone()).toBe('info')
    // The completed view leaves out partial snapshots over its limit; Live shows them all.
    const many = Array.from({ length: planLimits.statements + 1 }, (_, i) => ({ ...partial, id: 's' + i, nodes: [] }))
    await show({ running: true }, [], many)
    expect(tone()).toBe('info')
    await show({ running: false }, [], many)
    expect(tone()).toBe('warning')
    await show({ running: false })
    expect(tone()).toBe('info')
    parse.mockResolvedValueOnce({ ok: false, error: 'Truncated plan.' } as never)
    await show({ running: false }, [{ ...input, key: 'broken', read: async () => '<Broken />' }])
    await vi.waitFor(() => expect(tone()).toBe('warning'))
    expect(localHost.querySelector('.plan-viewer > .visually-hidden')?.textContent).toContain('Truncated plan.')
  } finally { await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove() }
})

it('keeps its toolbar controls in place as a live query ends and a second plan arrives', async () => {
  const localCache = new PlanPreparationCache(), localHost = document.createElement('div')
  document.body.append(localHost)
  const localRoot = createRoot(localHost)
  const retainedPlans = { getSnapshot: () => ({ entries: [] }), subscribe: () => () => {} }
  const show = (running: boolean, sources: PlanSource[]) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: { ...workbench, retainedPlans, planPreparation: localCache } as unknown as Workbench,
    children: createElement(PlanViewer, { sources, identity: 'query:steady', history: true, openDocument() {}, live: { queryId: 'q', running, note: '', model: emptyLivePlan } }) })))
  const fact = () => localHost.querySelector('.plan-tools-fact')!
  const reserved = () => [...fact().querySelectorAll('[data-reserve]')].map(entry => entry.getAttribute('data-reserve'))
  try {
    await show(true, [])
    expect(fact().textContent).toBe('Query running')
    expect(reserved()).toEqual(['Query running', 'Query ended'])
    await show(false, [input, { ...input, key: 'second' }])
    expect(fact().textContent).toBe('Query ended')
    expect(reserved()).toEqual(['Query running', 'Query ended'])
    // A query's plan opens Plan History beside Open plan document.
    expect(localHost.querySelector('.plan-tools [aria-label="Open Plan Document"]')!.nextElementSibling?.getAttribute('aria-label')).toBe('Plan history (0)')
    // The list of plans only shows with several, so it comes after every button.
    const list = localHost.querySelector('.plan-tools [aria-label="Plan XML Source"]')!, last = localHost.querySelector('.plan-tools [aria-label="Statement SQL"]')!
    expect(last.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  } finally { await act(async () => localRoot.unmount()); localCache.dispose(); localHost.remove() }
})

it('keeps the zoom in view beside another plan, where half the room is enough for only some of the toolbar', async () => {
  const preparation = new PlanPreparationCache(), wb = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const prepared = { notices: [], statements: [{ ...model.statements[0], sourceKey: 'document' }] }
  const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost)
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  const show = (props: Partial<PlanViewerProps>) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(PlanViewer, { identity: 'q', scope: 'q', sources: [], prepared, ...props }) })))
  const pinned = () => ['Fit Batch', 'Zoom Out', 'Zoom In'].map(name => localHost.querySelector(`.plan-tools button[aria-label="${name}"]`)!.closest('.scroll-strip-end') !== null)
  const lists = () => [...localHost.querySelectorAll<HTMLElement>('.plan-outline, .plan-inspector')].map(list => list.style.flexBasis)
  try {
    await show({})
    expect(pinned()).toEqual([false, false, false])
    const alone = lists()
    await show({ navigation: { selected: '' } })
    expect(pinned()).toEqual([true, true, true])
    expect(localHost.querySelectorAll('.plan-tools button[aria-label="Zoom In"]')).toHaveLength(1)
    expect(alone).toEqual(['220px', '260px'])
    expect(lists()).toEqual(['144px', '144px'])
  } finally { width.mockRestore(); await act(async () => localRoot.unmount()); preparation.dispose(); localHost.remove() }
})

it('marks a statement conversion warning on its root, in the statement list and in Warnings only without mutating the capture', async () => {
  const preparation = new PlanPreparationCache(), wb = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const source = model.statements[0], root = source.nodes[0]
  const prepared = { notices: [], statements: [{ ...source, sourceKey: 'document', warnings: ['PlanAffectingConvert'],
    nodes: [{ ...root, physicalOp: 'Child', id: 'child', parentId: root.id, nodeId: '1' }, root] }] }
  const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost)
  vi.stubGlobal('Worker', LayoutWorker)
  mocks.canvas.mockClear()
  try {
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(PlanViewer,
      { identity: 'statement-warnings', scope: 'statement-warnings', sources: [], prepared }) })))
    await act(async () => mocks.observe?.(true))
    await vi.waitFor(() => expect(mocks.canvas).toHaveBeenCalled())
    const cards = (mocks.canvas.mock.lastCall![0] as { statements: PlanDocument['statements'] }).statements[0].nodes
    expect(cards[1].warnings).toEqual(['Statement · PlanAffectingConvert'])
    expect(cards[0].warnings).toEqual([])
    expect(root.warnings).toEqual([])
    expect(localHost.querySelector('[aria-label="Plan Statement"] option')?.textContent).toContain('1 warning')
    expect(localHost.querySelector('.plan-warning-filter')?.textContent).toContain('Warnings only (1)')
    await act(async () => localHost.querySelector<HTMLInputElement>('.plan-warning-filter input')!.click())
    expect(localHost.querySelectorAll('.plan-operator-item')).toHaveLength(1)
    expect(localHost.querySelector('.plan-operator-item')?.getAttribute('title')).toContain('PlanAffectingConvert')
    expect(localHost.querySelector('.plan-operator-warning')).not.toBeNull()
  } finally { await act(async () => localRoot.unmount()); preparation.dispose(); localHost.remove() }
})

it('opens on the lone running statement, keeps a live batch together and accepts comparison targets', async () => {
  const preparation = new PlanPreparationCache(), wb = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const statements = ['a', 'b', 'c'].map(id => ({ ...model.statements[0], id, sourceKey: 'document', nodes: [{ ...model.statements[0].nodes[0], id: id + 'n' }] }))
  const prepared = { notices: [], statements }, places = layoutPlans(statements).statements, handle = createRef<PlanViewerHandle>()
  const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost)
  const show = (props: Partial<PlanViewerProps>) => act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(PlanViewer, { identity: 'opening', scope: 'opening', sources: [], controllerRef: handle, ...props }) })))
  const target = () => (mocks.canvas.mock.lastCall![0] as { openingTarget(): unknown }).openingTarget()
  const drawn = async () => { mocks.canvas.mockClear(); await act(async () => mocks.observe?.(true)); await vi.waitFor(() => expect(mocks.canvas).toHaveBeenCalled()) }
  vi.stubGlobal('Worker', LayoutWorker)
  try {
    const layoutChanged = vi.fn()
    await show({ prepared, navigation: { statement: 'b', layoutChanged } })
    await drawn()
    expect(target()).toEqual(places[1])
    expect(layoutChanged).toHaveBeenCalled()
    expect(handle.current!.statementArea('c')).toEqual(places[2])
    expect(handle.current!.statementArea('gone')).toBeUndefined()
    mocks.openingTargetChanged.mockClear()
    await show({ prepared, navigation: { statement: 'c', layoutChanged } })
    expect(mocks.openingTargetChanged).toHaveBeenCalled()
    expect(target()).toEqual(places[2])
    const both = { x: 1, y: 2, width: 3, height: 4 }
    await show({ prepared, navigation: { statement: 'c', openingTarget: () => both } })
    expect(target()).toBe(both)
    await act(async () => localRoot.render(null))
    const live: QueryPlanState = { queryId: 'q', running: true, note: '', model: { ...emptyLivePlan, statements } }
    await show({ identity: 'single-live', scope: 'single-live', live: { ...live, model: { ...live.model, statements: statements.slice(0, 1) } } })
    await drawn()
    expect(target()).toEqual(layoutPlans(statements.slice(0, 1)).statements[0])
    await act(async () => localRoot.render(null))
    await show({ identity: 'opening-live', scope: 'opening-live', live })
    await drawn()
    expect(target()).toBeUndefined()
    mocks.openingTargetChanged.mockClear()
    await show({ identity: 'opening-live', scope: 'opening-live', live: { ...live, running: false } })
    expect(mocks.openingTargetChanged).toHaveBeenCalled()
    expect(target()).toEqual(places[0])
  } finally { await act(async () => localRoot.unmount()); preparation.dispose(); localHost.remove() }
})

it('says it is ready when its graph is not in view, as with its SQL shown or its canvas scrolled away', async () => {
  const preparation = new PlanPreparationCache(), wb = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const prepared = { notices: [], statements: [{ ...model.statements[0], text: 'SELECT 1', sourceKey: 'document' }] }
  // A graph that is never laid out, so nothing but the rule itself can say it is ready.
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} })
  const open = async (canvas: boolean) => {
    const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost), ready = vi.fn()
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(PlanViewer, { identity: 'q', scope: 'q', sources: [], prepared, onReady: ready }) })))
    await act(async () => mocks.observe?.(true, canvas))
    return { ready, sql: () => localHost.querySelector<HTMLButtonElement>('.plan-tools button[aria-label="Statement SQL"]')!, close: async () => { await act(async () => localRoot.unmount()); localHost.remove() } }
  }
  try {
    const graph = await open(true)
    expect(graph.ready).not.toHaveBeenCalled()
    await act(async () => graph.sql().click())
    await graph.close()
    const restored = await open(true)
    expect(restored.sql().getAttribute('aria-pressed')).toBe('true')
    expect(restored.ready).toHaveBeenCalledOnce()
    await act(async () => restored.sql().click())
    await restored.close()
    const away = await open(false)
    expect(away.sql().getAttribute('aria-pressed')).toBe('false')
    expect(away.ready).toHaveBeenCalledOnce()
    await away.close()
  } finally { preparation.dispose() }
})

it('disables graph-only toolbar controls and skips GPU preparation in forced colors, then restores them when forced colors turn off', async () => {
  const listeners = new Set<() => void>()
  let forced = true
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(forced-colors: active)' && forced },
    addEventListener: (_: string, listener: () => void) => { listeners.add(listener) },
    removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) }
  }))
  vi.stubGlobal('Worker', LayoutWorker)
  const preparation = new PlanPreparationCache(), wb = { ...workbench, planPreparation: preparation } as unknown as Workbench
  const rootNode = { ...model.statements[0].nodes[0], id: 'parent', nodeId: '0', physicalOp: 'Top' }
  const childNode = { ...model.statements[0].nodes[0], id: 'child', parentId: 'parent', nodeId: '1', physicalOp: 'Scan' }
  const prepared = { notices: [], statements: [{ ...model.statements[0], text: 'SELECT 1', sourceKey: 'document', nodes: [rootNode, childNode] }] }
  const localHost = document.body.appendChild(document.createElement('div')), localRoot = createRoot(localHost)
  const handle = createRef<PlanViewerHandle>(), ready = vi.fn()
  const btn = (label: string) => localHost.querySelector<HTMLButtonElement>(`.plan-tools button[aria-label="${label}"]`)!
  try {
    mocks.canvas.mockClear()
    await act(async () => localRoot.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(PlanViewer, { identity: 'hc-plan', scope: 'hc-plan', sources: [], prepared, controllerRef: handle, onReady: ready }) })))
    await act(async () => mocks.observe?.(true, true))
    await act(async () => handle.current!.selectOperator('parent'))
    expect(mocks.canvas).not.toHaveBeenCalled()
    expect(handle.current!.drawsGraph()).toBe(false)
    expect(ready).toHaveBeenCalled()
    for (const label of ['Minimap', 'Row Flow', 'Collapse Inputs', 'Expand All', 'Fit Statement', 'Fit Batch', 'Zoom Out', 'Reset Zoom to 100%', 'Zoom In']) {
      expect(btn(label).disabled, label).toBe(true)
    }
    // Each says why, to a screen reader too; Row flow then goes on with what its widths mean.
    const why = 'the graph is not drawn in high contrast'
    for (const label of ['Minimap', 'Row Flow', 'Collapse Inputs', 'Expand All', 'Fit Statement', 'Fit Batch', 'Zoom Out', 'Reset Zoom to 100%', 'Zoom In']) {
      expect([btn(label).title, btn(label).getAttribute('aria-description')?.startsWith(why)], label).toEqual([`${label}: ${why}`, true])
    }
    expect(btn('Row Flow').getAttribute('aria-description')).toContain('Edge width')
    // Non-graph controls remain usable in high contrast.
    for (const label of ['Outline', 'Properties', 'Statement SQL']) {
      expect(btn(label).disabled, label).toBe(false)
    }
    // Turning forced colors off mounts the canvas and re-enables graph controls.
    forced = false
    await act(async () => { for (const listener of [...listeners]) listener() })
    await vi.waitFor(() => expect(mocks.canvas).toHaveBeenCalled())
    expect(handle.current!.drawsGraph()).toBe(true)
    for (const label of ['Minimap', 'Row Flow', 'Collapse Inputs', 'Fit Statement', 'Fit Batch', 'Zoom Out', 'Reset Zoom to 100%', 'Zoom In']) {
      expect(btn(label).disabled, `${label} after forced-colors off`).toBe(false)
      expect(`${btn(label).title} ${btn(label).getAttribute('aria-description')}`, label).not.toContain('high contrast')
    }
  } finally { await act(async () => localRoot.unmount()); preparation.dispose(); localHost.remove() }
})
