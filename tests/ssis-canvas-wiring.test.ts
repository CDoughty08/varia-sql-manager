// @vitest-environment happy-dom
// What the two SSIS designers hand to their canvas, Toolbox, menus and Properties; the rules themselves have tests of their own.
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDataFlowComponentDto, SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'
import { scopeItemsAround, scopePosition } from '../src/shared/ssis-studio/expression-scope'
import type { SsisPackageScopeView } from '../src/shared/ssis-studio/expressions'
import type { SsisExecutableDto, SsisNodeGeometryDto, SsisPackageGraphDto } from '../src/shared/ssis-studio/graph'
import type { SsisPropertyTarget } from '../src/shared/ssis-studio/properties'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { MenuTarget } from '../src/renderer/src/menus/targets'
import type { Camera, Rect } from '../src/renderer/src/plans/geometry'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import type { SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { PackageDesignerSessionStore, type PackageDesignerStoreHost } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import { minimapVisibilityStore } from '../src/renderer/src/ssis-studio/canvas/minimap-visibility'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { CANVAS_TOP_INSET } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'
import { withComponentRefId } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { SsisDirtyAndPanelsController } from '../src/renderer/src/ssis-studio/services/dirty-and-panels'
import type { SsisServiceHost } from '../src/renderer/src/ssis-studio/services/types'
import { liveSourceKeyForDataFlow, liveSourceKeyForPackage, SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface Placed extends Rect { readonly id: string }
interface Line { readonly id: string; readonly mid: { readonly x: number; readonly y: number } }
interface FakeEngine { readonly options: SsisCanvasOptions; drawn: readonly Line[]; items: readonly Placed[]; selected: ReadonlySet<string>; lines: ReadonlySet<string>; readonly cameras: Camera[]; readonly runReveals: number; readonly revealPending: boolean; readonly runActive: boolean }
const engines = vi.hoisted((): FakeEngine[] => [])
vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => ({
  SsisCanvasEngine: class {
    items: readonly Placed[]
    selected: ReadonlySet<string> = new Set()
    lines: ReadonlySet<string> = new Set()
    drawn: readonly Line[] = []
    readonly cameras: Camera[] = []
    runReveals = 0
    revealPending = false
    runActive = false
    constructor(readonly options: SsisCanvasOptions) {
      this.items = options.dataFlow?.scene.components ?? options.scene.nodes
      engines.push(this)
      queueMicrotask(() => { options.onInitialized?.() })
    }
    isReady() { return true }
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 320, height: 240 } }
    setCamera(camera: Camera) { this.cameras.push(camera) }
    revealNextRunningTask() { this.runReveals++; this.revealPending = true }
    cancelRunReveal() { this.revealPending = false }
    zoomToFit() {}
    setRunActive(active: boolean) { this.runActive = active }
    update(scene: { nodes: readonly Placed[]; constraints: readonly Line[] }, selected: ReadonlySet<string>, lines: ReadonlySet<string>) { this.items = scene.nodes; this.drawn = scene.constraints; this.selected = selected; this.lines = lines }
    updateDataFlow(scene: { components: readonly Placed[]; paths: readonly Line[] }, selected: ReadonlySet<string>, lines: ReadonlySet<string>) { this.items = scene.components; this.drawn = scene.paths; this.selected = selected; this.lines = lines }
    hitTestClient() { return { kind: 'canvas' } }
    hitTestDataFlowClient() { return { kind: 'canvas' } }
    setColors() {}
    setSurface() {}
    setActive() {}
    dispose() {}
  }
}))

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!(); engines.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals() })

const packageId = '11111111-1111-4111-8111-111111111111', flowId = '{44444444-4444-4444-8444-444444444444}', flowRef = 'Package\\Load'
const saved = (x: number, y: number): SsisNodeGeometryDto => ({ x, y, width: 228, height: 64 })
const task = (id: string, name: string, kind: SsisExecutableDto['kind']): SsisExecutableDto => ({
  id, refId: `Package\\${name}`, dtsId: id, objectName: name, creationName: `Microsoft.${kind}`, kind, isContainer: false, disabled: false, delayValidation: false, hasDataFlow: kind === 'DataFlow',
  dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: []
})
const component = (id: string, kind: SsisDataFlowComponentDto['kind']): SsisDataFlowComponentDto => ({
  id, refId: `${flowRef}\\${id}`, name: id, componentClassId: `Microsoft.${kind}`, kind, role: 'Transform', displayLabel: kind, inputs: [], outputs: [], columns: []
})
const loadTask = task(flowId, 'Load', 'DataFlow')
const nightly = {
  packageId, packageName: 'Nightly', relativePath: 'Nightly.dtsx', dtsId: `{${packageId}}`, refId: 'Package', protectionLevel: 'DontSaveSensitive',
  packageProperties: { objectName: 'Nightly', dtsId: `{${packageId}}`, protectionLevel: 'DontSaveSensitive', delayValidation: false, disableEventHandlers: false, propertyExpressions: [] },
  executables: [task('a', 'Child', 'ExecutePackage'), task('b', 'Prepare', 'ExecuteSql')], precedenceConstraints: [], eventHandlers: [],
  layout: { schemaVersion: 1, packageName: 'Nightly', seededFromDesignTime: false, controlFlow: { nodes: { 'Package\\Child': saved(60, 80), 'Package\\Prepare': saved(60, 220) }, annotations: [] }, dataFlows: {}, eventHandlers: {} }
} as SsisPackageGraphDto
const flow = {
  packageId, packageName: 'Nightly', taskId: flowId, taskRefId: flowRef, taskName: 'Load', protectionLevel: 'DontSaveSensitive', components: [component('a', 'Sort'), component('b', 'Aggregate')], paths: [],
  tracesByLineageId: {}, diagnostics: [], hasCycles: false, cycleComponentIds: [], layout: nightly.layout, taskLayout: { nodes: { [`${flowRef}\\a`]: saved(60, 80), [`${flowRef}\\b`]: saved(60, 260) }, annotations: [] },
  fileSha256: 'a'.repeat(64)
} as SsisDataFlowGraphDto
const schemaPlan = {
  changes: [{
    changeId: 'c', hopOrder: 1, componentId: 'b', componentName: 'b', componentKind: 'Aggregate', componentRole: 'Transform', changeKind: 'typeChanged', severity: 'safe', defaultSelected: true, canApply: true, lineageId: '1',
    columnName: 'Id', targetCollection: 'inputColumn', summary: 'Id is longer'
  }], safeCount: 1, warningCount: 0, breakingCount: 0, totalCount: 1, hasCycles: false, cycleComponentIds: [], warnings: []
}
const connections = [['Child.dtsx', 'file'], ['Mail', 'smtp']].map(([name, kind]) => ({ id: name, dtsId: `{${name}}`, name, kind, scope: 'package', packageId, propertyExpressions: [] }))

async function mountDesigner(designer: 'Control Flow' | 'Data Flow', graph = nightly, items = 2, more: { readonly snapshot?: object; readonly studio?: object; readonly sessions?: PackageDesignerSessionStore; readonly view?: object; readonly bind?: (publish: (change: object) => void) => void } = {}) {
  let width = 1000
  const height = 700, resized = new Set<() => void>()
  vi.stubGlobal('ResizeObserver', class {
    constructor(readonly callback: () => void) {}
    observe() { resized.add(this.callback) }
    disconnect() { resized.delete(this.callback) }
  })
  const stub = (key: 'clientWidth' | 'clientHeight' | 'offsetWidth' | 'offsetLeft' | 'offsetTop', read: (element: Element) => number) => {
    vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: Element) { return read(this) })
  }
  const minimap = (value: () => number) => (element: Element) => element.classList.contains('ssis-minimap') ? value() : 0
  stub('clientWidth', () => width)
  stub('clientHeight', () => height)
  stub('offsetWidth', minimap(() => 186))
  stub('offsetLeft', minimap(() => width - 198))
  stub('offsetTop', minimap(() => height - 152))

  let snapshot: object = {
    workspace: { kind: 'standalone', name: 'Nightly.dtsx', displayLocation: 'Nightly.dtsx', trusted: true, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } },
    packageReloadSeqByPackage: {}, extensions: null, extensionsTargetKey: null, extensionsLoading: false, extensionsError: '', winFormsSession: null, executionsByPackage: {}, attachedViewersByPackage: {},
    liveViewersByPackage: {}, diagnosticsByPackage: {}, executionTargets: { selectedTargetId: 'auto', targets: [] }, perfByPackage: {}, heatMapEnabledByPackage: {}, portabilityByPackage: {}, sharedScripts: [],
    blueprints: [], connectionsByProject: { [packageId]: connections }, testResults: {}, testingConnectionIds: [], busy: false, ...more.snapshot
  }
  const studioListeners = new Set<() => void>()
  more.bind?.(change => { snapshot = { ...snapshot, ...change }; for (const listener of [...studioListeners]) listener() })
  const subscribe = () => () => {}, constant = (value: unknown) => ({ getSnapshot: () => value, subscribe })
  const studio: Record<string, unknown> = {
    getSnapshot: () => snapshot, subscribe: (listener: () => void) => { studioListeners.add(listener); return () => { studioListeners.delete(listener) } },
    loadPackageGraph: async () => graph, loadDataFlow: async () => flow, registerActiveDocumentSaveHandler: () => () => {}, registerDirtyDocument: () => ({ dispose() {} }), ...more.studio
  }
  const properties = new SsisPropertiesStore(), columnLineage = new ColumnLineageStore()
  const menus = new Map<Element, (element: Element, from: Element) => MenuTarget | null>()
  const workbench = {
    platform: 'win32', commands: { execute: vi.fn() }, notifications: { notify: vi.fn(), dismissByKey: vi.fn(), dropActions: vi.fn() }, theme: constant({ active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }),
    connections: constant([]), settings: constant({ values: {} }), gestures: { ...constant({}), onGesture: subscribe, matches: () => false }, menuTargets: { register: (element: Element, provider: (element: Element, from: Element) => MenuTarget | null) => { menus.set(element, provider) } },
    ssisPanes: { ...constant({}), location: () => 'grid' }, ssisDocuments: { properties, columnLineage, packages: more.sessions },
    ssisStudio: new Proxy(studio, { get: (target, key) => key in target ? target[key as string] : vi.fn().mockResolvedValue(undefined) })
  } as unknown as Workbench
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; act(() => root.unmount()); host.remove() } }
  cleanups.push(unmount)
  let view: object = { packageGraph: graph, dataFlowTasks: [loadTask], activeTaskId: flowId, onSelectTask: vi.fn(), getAuthoritativeSidecar: () => graph.layout, onSidecarLayoutUpdated: vi.fn(), ...more.view }
  const render = () => act(() => root.render(createElement(WorkbenchProvider, {
    workbench, children: designer === 'Control Flow' ? createElement(PackageDesignerTab, { packageId, packageName: 'Nightly.dtsx', ...more.view }) : createElement(DataFlowView, view as Parameters<typeof DataFlowView>[0])
  })))
  render()
  await act(async () => {})
  // The package designer keeps the canvas of its event handlers beside this one.
  const engine = await vi.waitFor(async () => {
    await act(async () => {})
    return engines.findLast(item => item.items.length === items) ?? expect.fail('No canvas shows the two items.')
  })
  return {
    host, engine, properties, columnLineage, menus, unmount,
    changeView: (change: object) => { view = { ...view, ...change }; render() },
    press: (name: string) => act(async () => { [...document.querySelectorAll('button')].filter(button => button.textContent?.includes(name)).at(-1)!.click() }),
    changeStudio: (change: object) => act(() => { snapshot = { ...snapshot, ...change }; for (const listener of [...studioListeners]) listener() }),
    resize: (next: number) => act(() => { width = next; for (const callback of [...resized]) callback() }),
    /** Only what is rendered in the resize callback itself, which is what the browser paints next. */
    resizeUnflushed: (next: number) => {
      const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      environment.IS_REACT_ACT_ENVIRONMENT = false
      try { width = next; for (const callback of [...resized]) callback() } finally { environment.IS_REACT_ACT_ENVIRONMENT = true }
    },
    button: (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!,
    toolbox: () => host.querySelector<HTMLElement>('.ssis-toolbox'),
    at: (id: string) => { const item = engine.items.find(placed => placed.id === id)!; return { x: item.x, y: item.y } }
  }
}
const sessionStore = () => {
  const store = new PackageDesignerSessionStore({ registerDirtyDocument: () => ({ dispose() {} }), markDocumentClean() {}, savePackageLayout: vi.fn(async () => ({})) } as unknown as PackageDesignerStoreHost)
  cleanups.push(() => store.dispose())
  return store
}
const designers = [
  { designer: 'Control Flow', toolbox: 'SSIS Toolbox', minimap: 'Toggle Minimap', kind: '[data-ssis-toolbox-kind="ScriptTask"]' },
  { designer: 'Data Flow', toolbox: 'Data Flow Toolbox', minimap: 'Toggle Data Flow Minimap', kind: '[data-ssis-df-toolbox-kind="Sort"]' }
] as const
/** Whether the middle of a line, where its label is, was brought into the fake engine's viewport. */
const showsMiddle = (engine: FakeEngine, id: string) => { const { mid } = engine.drawn.find(line => line.id === id)!, camera = engine.cameras.at(-1)!; return mid.x + camera.x > 0 && mid.x + camera.x < 320 && mid.y + camera.y > CANVAS_TOP_INSET && mid.y + camera.y < 240 }
const meets = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

describe('a row of the Problems panel', () => {
  it('opens the variable, the package or the event handler it is about', async () => {
    const mail = task('m', 'Send Mail', 'SendMail')
    const graph = { ...nightly, eventHandlers: [{ id: 'h', refId: 'Package.EventHandlers[OnWarning]', dtsId: '{h}', eventName: 'OnWarning', disabled: false, executables: [mail], precedenceConstraints: [] }] } as unknown as SsisPackageGraphDto
    const problem = (code: string, more: object) => ({ code, severity: 'warning', source: 'linter', message: code, ...more })
    const linterDiagnostics = [
      problem('SSIS004', { surface: 'variables', objectName: 'User::BatchDate' }), problem('SSIS010', { surface: 'package', objectName: 'Nightly' }), problem('SSIS002', { surface: 'eventHandlers', nodeId: 'm', objectName: 'Send Mail' })
    ]
    const requestOpenPackageVariables = vi.fn()
    const { host, properties } = await mountDesigner('Control Flow', graph, 2, {
      studio: { requestOpenPackageVariables },
      snapshot: { diagnosticsByPackage: { [packageId]: { packageId, linterDiagnostics, validationDiagnostics: [], linting: false, validating: false, lintConfigLoaded: false, lintTruncated: false, validationTruncated: false, validationStatus: 'idle' } } }
    })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Problems"]')!.click() })
    const press = (code: string) => act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Package diagnostics"] button')].find(row => row.textContent?.includes(code))!.click() })
    await press('SSIS004')
    expect(requestOpenPackageVariables.mock.calls).toEqual([[undefined, packageId, 'Nightly.dtsx', 'User::BatchDate']])
    const open = vi.spyOn(properties, 'open')
    await press('SSIS010')
    expect(open).toHaveBeenCalledWith({ kind: 'package', packageId, packageName: 'Nightly' }, { focus: false })
    await press('SSIS002')
    expect(host.querySelector('[role="tab"][title="Event Handlers"]')?.getAttribute('aria-selected')).toBe('true')
    // The handler that holds the task, not the one the tab starts on.
    expect(engines.at(-1)?.items.map(item => item.id)).toEqual(['m'])
  })
})

describe('a run of the package designer', () => {
  it('offers its properties to the Properties pane once the package is loaded, not before', async () => {
    const offered: unknown[] = [], register = SsisPropertiesStore.prototype.registerLiveSource
    vi.spyOn(SsisPropertiesStore.prototype, 'registerLiveSource').mockImplementation(function (this: SsisPropertiesStore, source) {
      offered.push([source.packageName, source.describe({ kind: 'package', packageId, packageName: 'Nightly.dtsx' }) !== null])
      return register.call(this, source)
    })
    let offeredWhileLoading = -1
    await mountDesigner('Control Flow', nightly, 2, { studio: { loadPackageGraph: async () => { await Promise.resolve(); offeredWhileLoading = offered.length; return nightly } } })
    expect(offeredWhileLoading).toBe(0)
    expect(offered.length).toBeGreaterThan(0)
    expect(offered.every(entry => JSON.stringify(entry) === '["Nightly",true]')).toBe(true)
  })

  const execution = (status: string, more: object = {}) => ({
    executionsByPackage: { [packageId]: { runId: 'run-1', packageId, packageName: 'Nightly', scope: 'package', status, targetBand: '16.0', startedAtMs: 1, nodeStatuses: {}, pathRowCounts: {}, logs: [], errorCount: 0, warningCount: 0, droppedCount: 0, skippedExecutableIds: [], ...more } }
  })
  const viewer = {
    runId: 'run-1', viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows', state: 'released', iterationIndex: 1, columns: [], rows: [], totalRowsSeen: 0, rowsSampled: 0, truncatedCells: 0, optimizedOutCount: 0,
    columnsTruncated: false, rowsCapped: false, bytesCapped: false, omittedRows: 0, paused: false, endOfRowset: false, lastSeq: 0
  }

  it('shows the first task it reaches when it opens the output, and only then', async () => {
    const startLocalExecution = vi.fn(async () => ({ supported: true, runId: 'run-1' }))
    const { engine, press } = await mountDesigner('Control Flow', nightly, 2, { studio: { startLocalExecution } })
    await press('Run Package')
    await vi.waitFor(() => expect(startLocalExecution).toHaveBeenCalledTimes(1))
    expect(engine.runReveals).toBe(1)
    await press('Run Package')
    await vi.waitFor(() => expect(startLocalExecution).toHaveBeenCalledTimes(2))
    expect(engine.runReveals).toBe(1)
  })

  it.each([
    ['is refused', async () => ({ supported: false, reason: 'host-unavailable', message: 'No host.' })],
    ['fails to start', async () => { throw new Error('No host.') }]
  ])('leaves the diagram alone later when it %s', async (_name, start) => {
    const startLocalExecution = vi.fn(start)
    const { engine, press } = await mountDesigner('Control Flow', nightly, 2, { studio: { startLocalExecution } })
    await press('Run Package')
    await vi.waitFor(() => expect(startLocalExecution).toHaveBeenCalledTimes(1))
    expect(engine.runReveals).toBe(1)
    await vi.waitFor(() => expect(engine.revealPending).toBe(false))
  })

  it('leaves the diagram alone later when it ended before the canvas saw a task running', async () => {
    const { engine, press, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { studio: { startLocalExecution: async () => ({ supported: true, runId: 'run-1' }) } })
    await press('Run Package')
    await vi.waitFor(() => expect(engine.runReveals).toBe(1))
    changeStudio(execution('running'))
    expect(engine.revealPending).toBe(true)
    changeStudio(execution('succeeded'))
    expect(engine.revealPending).toBe(false)
  })

  it('gives its viewers its final state', async () => {
    const { host, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { snapshot: { ...execution('running'), attachedViewersByPackage: { [packageId]: [{ viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows' }] }, liveViewersByPackage: { [packageId]: { dv: viewer } } } })
    const shown = () => host.querySelector('[data-testid="ssis-dv-status"]')?.textContent
    const reserved = () => [...host.querySelectorAll('.ssis-dv-bar [role="status"] [data-reserve], .ssis-dv-tabs [data-reserve]')].map(part => part.getAttribute('data-reserve'))
    const before = reserved()
    expect(before).toEqual(expect.arrayContaining(['50,000', 'Ready', 'Streaming', 'Succeeded', 'Canceled']))
    await vi.waitFor(() => expect(shown()).toBe('Ended'))
    changeStudio(execution('failed'))
    expect(shown()).toBe('Failed')
    changeStudio(execution('cancelled'))
    expect(shown()).toBe('Canceled')
    // So the buttons after them stay, and as many of them, whatever the viewer's state.
    expect(reserved()).toEqual(before)
  })

  it('lets a viewer be paused only while it is live, in a run that goes on too', async () => {
    const streaming = { ...viewer, state: 'streaming' }, shown = (value: object) => ({ liveViewersByPackage: { [packageId]: { dv: value } } })
    const { button, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { snapshot: { ...execution('running'), attachedViewersByPackage: { [packageId]: [{ viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows' }] }, ...shown(streaming) } })
    const detach = () => [...document.querySelectorAll<HTMLButtonElement>('.ssis-dv-bar button')].find(item => item.textContent === 'Detach')!
    await vi.waitFor(() => expect(button('Pause').disabled).toBe(false))
    expect(detach().title).toMatch(/live tap/)
    changeStudio(shown(viewer))
    expect(button('Pause').disabled).toBe(true)
    // What is left to detach is the attachment for the next run.
    expect(detach().title).toMatch(/^Remove/)
  })

  it('starts the columns of a viewer as wide as their type, however short the first rows are', async () => {
    const width = async (length: number) => {
      const live = { ...viewer, state: 'streaming', columns: [{ name: 'C', dataType: 'DT_WSTR', length, lineageId: '1' }], rows: [['ab']], totalRowsSeen: 1, rowsSampled: 1 }
      const { host, unmount } = await mountDesigner('Control Flow', nightly, 2, { snapshot: { ...execution('running'), attachedViewersByPackage: { [packageId]: [{ viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows' }] }, liveViewersByPackage: { [packageId]: { dv: live } } } })
      const header = await vi.waitFor(() => host.querySelector<HTMLElement>('.ssis-dv-body [role="columnheader"][aria-colindex="2"]') ?? expect.fail(host.querySelector('.ssis-dv-body')?.innerHTML ?? 'No viewer'))
      const value = parseFloat(header.style.width)
      unmount()
      return value
    }
    const short = await width(2)
    expect(short).toBeGreaterThan(0)
    expect(await width(50)).toBeGreaterThan(short * 1.5)
  })

  it('says under the rows of a viewer how many are missing, and that it shows only the first', async () => {
    const live = { ...viewer, state: 'completed', columns: [{ name: 'C', dataType: 'DT_I4', lineageId: '1' }], rows: [['1'], ['2']], totalRowsSeen: 60_000, rowsSampled: 2, rowsCapped: true, omittedRows: 3 }
    const { host } = await mountDesigner('Control Flow', nightly, 2, { snapshot: { ...execution('succeeded'), attachedViewersByPackage: { [packageId]: [{ viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows' }] }, liveViewersByPackage: { [packageId]: { dv: live } } } })
    const strip = await vi.waitFor(() => host.querySelector<HTMLElement>('.ssis-dv-body .rg-strip') ?? expect.fail(host.querySelector('.ssis-dv-body')?.innerHTML ?? 'No viewer'))
    expect(strip.textContent).toContain('3 rows could not be shown')
    expect(strip.textContent).toContain('Showing the first')
  })

  it('says in the output how many older messages were left out', async () => {
    const { host, press, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { studio: { startLocalExecution: async () => ({ supported: true, runId: 'run-1' }) } })
    await press('Run Package')
    const log = [{ seq: 1, timestampMs: 1, level: 'info', source: 'Package', message: 'Started' }]
    changeStudio(execution('running', { logs: log, trimmedCount: 1_234 }))
    await vi.waitFor(() => expect(host.querySelector('.ssis-exec-log-note')?.textContent).toBe(`${(1_234).toLocaleString()} older messages left out.`))
  })

  it('tells the canvases of its Control Flow and Data Flow that it runs before the output opens, until the run is over', async () => {
    let flowEngine: FakeEngine | undefined
    const seen: (boolean | undefined)[] = []
    const startLocalExecution = vi.fn(async () => { seen.push(engine.runActive, flowEngine?.runActive); return { supported: true, runId: 'run-1' } })
    const { engine, host, press, changeStudio } = await mountDesigner('Control Flow', { ...nightly, executables: [...nightly.executables, loadTask] }, 3, { studio: { startLocalExecution } })
    await act(async () => { [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => /^Data Flow/.test(tab.getAttribute('aria-label') ?? tab.textContent ?? ''))!.click() })
    flowEngine = await vi.waitFor(async () => { await act(async () => {}); return engines.find(item => item.options.dataFlow) ?? expect.fail('No Data Flow canvas.') })
    expect([engine.runActive, flowEngine.runActive]).toEqual([false, false])
    await press('Run Package')
    await vi.waitFor(() => expect(startLocalExecution).toHaveBeenCalledTimes(1))
    expect(seen).toEqual([true, true])
    changeStudio(execution('running'))
    expect([engine.runActive, flowEngine.runActive]).toEqual([true, true])
    // The tooltip is in the user's words, whatever is sent to the host.
    expect([...host.querySelectorAll('.ssis-studio-run-bar button')].find(item => /^Stop/.test(item.getAttribute('title') ?? ''))?.getAttribute('title')).toBe('Stop active local SSIS execution')
    changeStudio(execution('succeeded'))
    expect([engine.runActive, flowEngine.runActive]).toEqual([false, false])
  })

  it('names the process of its target in the Paused popup', async () => {
    await mountDesigner('Control Flow', nightly, 2, { snapshot: execution('paused', { ssisHostPid: 4242, targetKind: 'localCrossPlatform' }) })
    expect(document.querySelector('.ssis-attach-pid-label')?.textContent).toBe('Varia.Ssis.Runner (.NET):')
  })

  it('names an imported run on the Heat Map button, and no run of its own', async () => {
    const perf = (source: string) => ({ perfByPackage: { [packageId]: { packageId, packageName: 'Nightly', source, executionId: 77, status: 'succeeded', totalDurationMs: 5, criticalPathMs: 5, criticalPathNodeIds: [], peakParallelism: 1, matchedNodeCount: 0, nodes: [], spans: [], heatMapByNodeId: {} } } })
    const { host, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { snapshot: perf('ssisdb') })
    const heat = () => [...host.querySelectorAll('.ssis-studio-run-bar button')].find(button => button.textContent?.includes('Heat Map'))!
    expect(heat().querySelector('.ssis-sub-tab-count')?.textContent).toContain('77')
    changeStudio(perf('local'))
    expect(heat().querySelector('.ssis-sub-tab-count')).toBeNull()
  })
})

describe.each(designers)('the $designer designer', ({ designer, toolbox, minimap, kind }) => {
  it('brings an item added from the Toolbox into view, selected', async () => {
    const { host, engine } = await mountDesigner(designer)
    engine.cameras.length = 0
    await act(async () => { host.querySelector(kind)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(engine.items).toHaveLength(3)
    const added = engine.items.find(item => item.id !== 'a' && item.id !== 'b')!, camera = engine.cameras.at(-1)!
    expect([...engine.selected]).toEqual([added.id])
    expect(camera).toBeDefined()
    expect(added.x + camera.x).toBeGreaterThanOrEqual(0)
    expect(added.y + camera.y + added.height).toBeLessThanOrEqual(240)
  })

  it('brings an inserted shared script, blueprint and Script Component into view, selected', async () => {
    const controlFlow = designer === 'Control Flow', prefix = controlFlow ? '' : 'df-', bounds = { ...saved(3_000, 2_000) }
    const script = { name: 'Audit', kind: controlFlow ? 'scriptTask' : 'scriptComponent', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: '', usages: [] }
    const blueprint = { name: 'Standard', kind: controlFlow ? 'controlFlow' : 'dataFlow', version: '1.0', nodeCount: 1, edgeCount: 0, slots: { connections: [], parameters: [], variables: [], inputColumns: [] }, scripts: [] }
    const studio = {
      insertSharedScript: async () => ({ kind: script.kind, mode: 'copy', isLinked: false, targetId: 'script', dtsId: 'script', displayName: 'Audit', vstaProjectName: 'ST_1', sourcePath: 'scripts/Audit', tier: 'tierA' }),
      instantiateBlueprint: async () => controlFlow
        ? { addedExecutables: [task('print', 'Print', 'SendMail')], addedConstraints: [], addedLayoutNodes: { 'Package\\Print': bounds }, instanceRef: { memberIds: ['print'] } }
        : { dataFlow: { ...flow, components: [...engine.items.map(item => component(item.id, 'Sort')), component('print', 'Sort')] }, addedLayoutNodes: { [`${flowRef}\\print`]: bounds }, instanceRef: { memberIds: ['print'] } }
    }
    const { host, engine, press } = await mountDesigner(designer, nightly, 2, { snapshot: { sharedScripts: [script], blueprints: [blueprint] }, studio })
    const inView = (ids: readonly string[]) => {
      expect([...engine.selected]).toEqual(ids)
      const camera = engine.cameras.at(-1)!, item = engine.items.find(placed => placed.id === ids[0])!
      expect(camera).toBeDefined()
      expect(item.x + camera.x).toBeGreaterThanOrEqual(0)
      expect(item.y + camera.y).toBeGreaterThanOrEqual(0)
      expect(item.y + camera.y + item.height).toBeLessThanOrEqual(240)
    }
    const insert = async (kind: string) => {
      engine.cameras.length = 0
      await act(async () => { host.querySelector(`[data-ssis-${prefix}toolbox-${kind}]`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    }
    await insert('shared-script')
    expect(engine.items).toHaveLength(3)
    inView([engine.items.find(item => item.id !== 'a' && item.id !== 'b')!.id])
    await insert('blueprint')
    await act(async () => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(engine.items).toHaveLength(4)
    inView(['print'])
    if (controlFlow) return
    // A Script Component asks for its type first.
    const there = new Set(engine.items.map(item => item.id))
    await insert('kind="ScriptComponent"')
    expect(engine.items).toHaveLength(4)
    await press('Insert on Canvas')
    expect(engine.items).toHaveLength(5)
    inView([engine.items.find(item => !there.has(item.id))!.id])
  })

  const select = (engine: FakeEngine, id: string) => act(() => { if (designer === 'Data Flow') engine.options.dataFlow!.onSelectComponents(new Set([id])); else engine.options.onSelectNodes(new Set([id])) })

  it('makes a dragged item give way to what is there', async () => {
    const { engine, at } = await mountDesigner(designer)
    const stood = at('b'), start = at('a')
    await act(async () => { engine.options.onCommitDrag(20, 130, undefined, new Set(['a'])) })
    expect(at('b')).toEqual(stood)
    expect(at('a')).not.toEqual(start)
    const [a, b] = ['a', 'b'].map(id => engine.items.find(item => item.id === id)!)
    expect(meets(a!, b!)).toBe(false)
  })

  it('moves an item exactly as far as an arrow key says, close to another or not', async () => {
    const { engine, host, at } = await mountDesigner(designer)
    select(engine, 'a')
    const start = at('a'), stood = at('b'), canvas = getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
    // Onto its neighbour, which a drag would keep it off.
    const down = stood.y - start.y - 30
    await act(async () => { canvas.nudgeSelection!(8, 0) })
    expect(at('a')).toEqual({ x: start.x + 8, y: start.y })
    await act(async () => { canvas.nudgeSelection!(0, down) })
    expect(at('a')).toEqual({ x: start.x + 8, y: start.y + down })
    if (designer === 'Data Flow') return
    // A container right below a compact task is drawn below its saved place, and what is in it with it.
    const box = { ...task('box', 'Box', 'Sequence'), creationName: 'STOCK:SEQUENCE', isContainer: true, executables: [{ ...task('in', 'In', 'ExecuteSql'), refId: 'Package\\Box\\In' }] }
    const controlFlow = { nodes: { 'Package\\Child': { x: 60, y: 80, width: 150, height: 42 }, 'Package\\Box': { x: 60, y: 146, width: 300, height: 200 }, 'Package\\Box\\In': saved(84, 200) }, annotations: [] }
    const nested = await mountDesigner(designer, { ...nightly, executables: [nightly.executables[0]!, box], layout: { ...nightly.layout, controlFlow } }, 3)
    const inside = nested.at('in')
    expect(inside.y).toBeGreaterThan(200)
    select(nested.engine, 'in')
    await act(async () => { getSsisCanvasController(nested.host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.nudgeSelection!(8, 0) })
    expect(nested.at('in')).toEqual({ x: inside.x + 8, y: inside.y })
  })

  it('zooms to fit clear of the minimap', async () => {
    const { engine, button } = await mountDesigner(designer)
    expect(engine.options.overlays!().minimap).toEqual({ width: 198, height: 152 })
    act(() => button(minimap).click())
    expect(engine.options.overlays!().minimap).toBeUndefined()
  })

  it('opens its Toolbox and shows its minimap only where there is room, and says so', async () => {
    const { button, toolbox: shown, resize } = await mountDesigner(designer), open = `Toggle ${toolbox}`
    const state = (label: string) => { const toggle = button(label); return { pressed: toggle.getAttribute('aria-pressed'), disabled: toggle.disabled, title: toggle.title } }
    expect(shown()).not.toBeNull()
    expect([state(open), state(minimap)]).toEqual([{ pressed: 'true', disabled: false, title: open }, { pressed: 'true', disabled: false, title: 'Toggle Minimap' }])

    // Toasts stay clear of a minimap that is shown, and only of one that is.
    expect(minimapVisibilityStore.getSnapshot()).toBe(1)

    // Half a window: closed until the user opens it.
    resize(500)
    expect(shown()).toBeNull()
    act(() => button(open).click())
    expect(shown()).not.toBeNull()

    // A narrower half has no room for it at all, and it is back as soon as there is.
    resize(243)
    expect(shown()).toBeNull()
    expect([state(open), state(minimap)]).toEqual([
      { pressed: 'false', disabled: true, title: `The designer is too narrow for the ${toolbox}` }, { pressed: 'false', disabled: true, title: 'The minimap is hidden in a canvas this small' }
    ])
    expect(minimapVisibilityStore.getSnapshot()).toBe(0)
    resize(500)
    expect(shown()).not.toBeNull()
    expect(minimapVisibilityStore.getSnapshot()).toBe(1)
    expect(state(minimap).pressed).toBe('true')
    act(() => button(open).click())
    resize(1000)
    expect(shown()).toBeNull()
  })

  it('keeps its Toolbox closed for want of room while it is not displayed and when it is again', async () => {
    const { button, toolbox: shown, resize, resizeUnflushed } = await mountDesigner(designer), hide = () => { resize(0); expect(shown()).toBeNull() }
    resize(415)
    expect(shown()).toBeNull()
    hide()
    resize(415)
    expect(shown()).toBeNull()

    // One the user opened, in a designer with no room for any.
    act(() => button(`Toggle ${toolbox}`).click())
    expect(shown()).not.toBeNull()
    resize(300)
    hide()

    // Its pane got another size meanwhile: right before it is painted, not a render later.
    resizeUnflushed(1000)
    expect(shown()).not.toBeNull()
    resize(0)
    expect(shown()).not.toBeNull()
    resizeUnflushed(300)
    expect(shown()).toBeNull()
  })

  it('closes its Toolbox with the first click where there is room, and keeps it closed when the tab is opened again', async () => {
    const sessions = sessionStore()
    const first = await mountDesigner(designer, nightly, 2, { sessions })
    act(() => first.button(`Toggle ${toolbox}`).click())
    expect(first.toolbox()).toBeNull()
    first.unmount()
    engines.length = 0
    const second = await mountDesigner(designer, nightly, 2, { sessions })
    expect(second.toolbox()).toBeNull()
    act(() => second.button(`Toggle ${toolbox}`).click())
    expect(second.toolbox()).not.toBeNull()
  })

  it('gives the background its own menu while something is selected', async () => {
    const { engine, menus } = await mountDesigner(designer)
    select(engine, 'a')
    const surface = engine.options.root, [element, provider] = [...menus].find(([registered]) => registered.contains(surface) || surface.contains(registered))!
    expect(provider(element, element)).toMatchObject({ kind: 'ssisCanvas', targetKind: 'task', nodeId: 'a' })
    act(() => { surface.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 10 })) })
    expect(provider(element, element)).toMatchObject({ kind: 'ssisCanvas', targetKind: 'canvas' })
  })
})

describe('what the designers pass on', () => {
  it('makes a task dropped into a container give way there', async () => {
    const box = { ...task('box', 'Box', 'Sequence'), isContainer: true, executables: [{ ...task('c', 'Inside', 'ExecuteSql'), refId: 'Package\\Box\\Inside' }] }
    const layout = { ...nightly.layout, controlFlow: { annotations: [], nodes: { 'Package\\Child': saved(60, 80), 'Package\\Box': { x: 500, y: 80, width: 340, height: 220 }, 'Package\\Box\\Inside': saved(540, 140) } } }
    const { engine, at } = await mountDesigner('Control Flow', { ...nightly, executables: [task('a', 'Child', 'ExecutePackage'), box], layout } as SsisPackageGraphDto, 3)
    const stood = at('c')
    // A little above the task that is there, which would otherwise be the one pushed down.
    await act(async () => { engine.options.onCommitDrag(490, 45, { reparent: true, targetContainerId: 'box' } as never, new Set(['a'])) })
    const [a, c] = ['a', 'c'].map(id => engine.items.find(item => item.id === id)!)
    expect(meets(a!, c!)).toBe(false)
    expect(at('c')).toEqual(stood)
  })

  it.each([['renamed', 'Package\\Seq\\Renamed'], ['moved', 'Package\\Other\\Load']])('puts a Data Flow first read after its task was %s, and not saved, under the task it has now', async (_, liveRef) => {
    const savedRef = 'Package\\Seq\\Load', at = (ref: string, name: string) => ({ ...component(name, name === 'Source' ? 'OleDbSource' : 'DerivedColumn'), id: `${ref}\\${name}`, refId: `${ref}\\${name}` })
    const idColumn = (ref: string) => `${ref}\\Source.Outputs[Out].Columns[Id]`
    const derived = {
      ...at(savedRef, 'Derive'), outputDetails: [{ id: `${savedRef}\\Derive.Outputs[Out]`, name: 'Out', isErrorOut: false, properties: [{ name: 'Expression', value: `#{${idColumn(savedRef)}} > 1` }], externalMetadataColumns: [],
        outputColumns: [{ name: 'Next', properties: [{ name: 'Expression', value: `1 + #{${idColumn(savedRef)}}` }, { name: 'SortColumnId', value: idColumn(savedRef) }, { name: 'FriendlyExpression', value: '1 + [Id]' }] }] }]
    }
    const onDisk = { ...flow, taskRefId: savedRef, components: [at(savedRef, 'Source'), derived], taskLayout: { nodes: {}, annotations: [] } } as SsisDataFlowGraphDto
    // The unsaved change has already taken the layout along.
    const layout = { ...nightly.layout, dataFlows: { [liveRef]: { nodes: { [`${liveRef}\\Source`]: saved(700, 80), [`${liveRef}\\Derive`]: saved(700, 500) }, annotations: [] } } }
    const open = { ...loadTask, refId: liveRef, objectName: liveRef.split('\\').at(-1)! }
    const container = (name: string): SsisExecutableDto => ({ ...task(`{${name}}`, name, 'Sequence'), isContainer: true, executables: liveRef.startsWith(`Package\\${name}\\`) ? [open] : [] })
    const refreshMetadata = vi.fn(async () => ({ ok: true, status: 'succeeded', engine: 'none', componentId: `${savedRef}\\Source`, message: 'Refreshed', warnings: [], dataFlow: onDisk }))
    const planSchemaPropagation = vi.fn(async (_input: { refreshedComponentId: string; components: readonly { refId: string }[] }) => ({ plan: { totalCount: 0 }, dataFlow: onDisk }))
    const instantiateBlueprint = async () => ({ dataFlow: { ...onDisk, components: [...onDisk.components, at(savedRef, 'Print')] }, addedLayoutNodes: { [`${savedRef}\\Print`]: saved(1_400, 80) }, instanceRef: { memberIds: [`${savedRef}\\Print`] } })
    const blueprint = { name: 'Standard', kind: 'dataFlow', version: '1.0', nodeCount: 1, edgeCount: 0, slots: { connections: [], parameters: [], variables: [], inputColumns: [] }, scripts: [] }
    const applySchemaPropagation = vi.fn(async () => ({ dataFlow: onDisk, appliedCount: 1, remainingPlan: { totalCount: 0 } })), detachSharedScript = vi.fn(async () => ({ newSourcePath: 'scripts/Source' }))
    const onSidecarLayoutUpdated = vi.fn(), sessions = sessionStore()
    const { engine, host, changeStudio, changeView, columnLineage, press } = await mountDesigner('Data Flow', { ...nightly, projectId: 'project', layout }, 2, {
      sessions, snapshot: { blueprints: [blueprint] }, studio: { loadDataFlow: async () => onDisk, refreshMetadata, planSchemaPropagation, applySchemaPropagation, detachSharedScript, instantiateBlueprint }, view: { dataFlowTasks: [open], packageDirty: true, onSidecarLayoutUpdated }
    })
    const ids = ['Source', 'Derive'].map(name => `${liveRef}\\${name}`)
    const scopeOf = (refId: string) => scopePosition([
      { id: 'Package', dtsId: '{P}' }, { id: 'Package\\Seq', dtsId: '{Seq}', parentScopeId: 'Package' }, { id: 'Package\\Other', dtsId: '{Other}', parentScopeId: 'Package' }, { id: savedRef, dtsId: flowId, parentScopeId: 'Package\\Seq' }
    ] as unknown as readonly SsisPackageScopeView[], refId, scopeItemsAround({ executables: [container('Seq'), container('Other')] }, refId)).scopeId
    const expectUnderTask = () => {
      expect(engine.items.map(item => [item.id, item.x, item.y])).toEqual([[ids[0], 700, 80], [ids[1], 700, 500]])
      expect(engine.items.map(item => scopeOf(item.id))).toEqual([savedRef, savedRef])
      const session = sessions.get(packageId)!.dataFlows.get(flowId)!
      expect(session.taskMeta).toEqual({ taskId: flowId, taskName: open.objectName, taskRefId: liveRef })
      const details = session.history.current.components[1]!.outputDetails![0]!
      expect(details.properties![0]!.value).toBe(`#{${idColumn(liveRef)}} > 1`)
      expect(details.outputColumns[0]!.properties!.map(property => property.value)).toEqual([`1 + #{${idColumn(liveRef)}}`, idColumn(liveRef), '1 + [Id]'])
      expect(JSON.stringify(session.history.current)).not.toContain(JSON.stringify(savedRef).slice(1, -1))
    }
    expectUnderTask()
    expect(onSidecarLayoutUpdated).toHaveBeenLastCalledWith(liveRef, layout.dataFlows[liveRef], false)

    // A metadata refresh reads the saved package too, where the backend finds the component by its id; its answer goes under the task as well.
    act(() => engine.options.dataFlow!.onSelectComponents(new Set([ids[0]!])))
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    expect(refreshMetadata).toHaveBeenCalledWith(expect.objectContaining({ taskId: flowId, componentId: ids[0] }))
    expect(planSchemaPropagation.mock.lastCall![0]).toMatchObject({ refreshedComponentId: ids[0], components: ids.map(refId => ({ refId })) })
    expectUnderTask()

    // So does what applying the changes it found gives back.
    planSchemaPropagation.mockResolvedValueOnce({ plan: schemaPlan, dataFlow: onDisk })
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    act(() => columnLineage.binding!.onOpenPropagationDrawer!())
    await press('Apply Selected (1)')
    expect(applySchemaPropagation).toHaveBeenCalledTimes(1)
    expectUnderTask()

    // So does what is read again once a shared script is detached.
    await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!.detachScriptToLocalCopy!(ids[0]!) })
    expect(detachSharedScript).toHaveBeenCalledTimes(1)
    expectUnderTask()

    // So does what a blueprint adds.
    await act(async () => { host.querySelector('[data-ssis-df-toolbox-blueprint]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    await act(async () => { document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(engine.items.map(item => [item.id, item.x, item.y])).toEqual([[ids[0], 700, 80], [ids[1], 700, 500], [`${liveRef}\\Print`, 1_400, 80]])
    expect([...engine.selected]).toEqual([`${liveRef}\\Print`])

    // And so does a reload.
    await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } }) })
    expectUnderTask()

    // The refresh form stays on its component when the task gets yet another name meanwhile.
    act(() => engine.options.dataFlow!.onSelectComponents(new Set([ids[0]!])))
    await press('Refresh Metadata')
    await act(async () => changeView({ dataFlowTasks: [{ ...open, refId: 'Package\\Seq\\Again', objectName: 'Again' }] }))
    expect(engine.items[0]!.id).toBe('Package\\Seq\\Again\\Source')
    refreshMetadata.mockClear()
    await press('Run Metadata Refresh')
    expect(refreshMetadata).toHaveBeenCalledWith(expect.objectContaining({ taskId: flowId, componentId: 'Package\\Seq\\Again\\Source' }))
  })

  it('saves the place of a script component that comes back taller once detached, and moves nothing else', async () => {
    const linked = { ...component('s', 'ScriptComponent'), refId: `${flowRef}\\s` }
    const column = (name: string) => ({
      lineageId: `s.${name}`, name, formattedType: 'i4', componentId: 's', componentName: 's', originComponentId: 's', originComponentName: 's', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    })
    const before = { ...flow, components: [linked, component('b', 'Aggregate')], taskLayout: { nodes: { [`${flowRef}\\s`]: saved(60, 80), [`${flowRef}\\b`]: saved(60, 190) }, annotations: [] } } as SsisDataFlowGraphDto
    const after = { ...before, components: [{ ...linked, columns: [column('Code'), column('Text')] }, before.components[1]!] }
    let detached = false
    const sessions = sessionStore()
    const { host, engine, at } = await mountDesigner('Data Flow', { ...nightly, projectId: 'project' }, 2, {
      sessions, studio: { loadDataFlow: async () => detached ? after : before, detachSharedScript: async () => { detached = true; return { newSourcePath: 'scripts/s' } } }
    })
    const stood = at('b'), script = at('s')
    await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!.detachScriptToLocalCopy!('s') })
    await vi.waitFor(() => expect(engine.items[0]!.height).toBeGreaterThan(64))
    expect(at('b')).toEqual(stood)
    expect(at('s')).not.toEqual(script)
    expect(sessions.get(packageId)!.dfPendingLayout!.dataFlows[flowRef]!.nodes[`${flowRef}\\s`]).toMatchObject(at('s'))
  })

  it('keeps the traced column when its component is renamed on the canvas, and when that is undone', async () => {
    const before = `${flowRef}\\a.Outputs[Out].Columns[Id]`, after = `${flowRef}\\Renamed.Outputs[Out].Columns[Id]`
    const column = { lineageId: before, name: 'Id', formattedType: 'i4', componentId: 'a', componentName: 'a', originComponentId: 'a', originComponentName: 'a', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }
    const trace = {
      lineageId: before, columnName: 'Id', formattedType: 'i4', originComponentId: 'a', originComponentName: 'a', upstreamComponentIds: [], downstreamComponentIds: [], highlightedComponentIds: ['a'], highlightedPathIds: [],
      errorBranchPathIds: [], highlightedLineageIds: [before], hops: [], diagnostics: []
    }
    const traced = { ...flow, components: [{ ...component('a', 'Sort'), columns: [column] }, component('b', 'Aggregate')], tracesByLineageId: { [before]: trace } }
    const { host, engine, columnLineage } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: async () => traced } })
    const canvas = getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!
    act(() => engine.options.dataFlow!.onClickColumnPill('a', before))
    expect(columnLineage.binding!.activeLineageId).toBe(before)
    act(() => canvas.renameSelected!('a'))
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('.canvas-inline-rename-input')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Renamed')
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(engine.items.map(item => (item as unknown as { component: SsisDataFlowComponentDto }).component.name)).toEqual(['Renamed', 'b'])
    expect(columnLineage.binding!.activeLineageId).toBe(after)
    act(() => canvas.undo())
    expect(columnLineage.binding!.activeLineageId).toBe(before)
  })

  it('opens an empty Data Flow in a view of its own, not in that of the one shown before', async () => {
    const other = task('{55555555-5555-4555-8555-555555555555}', 'Empty', 'DataFlow')
    const studio = { loadDataFlow: async ({ taskId }: { taskId: string }) => taskId === other.id ? { ...flow, taskId: other.id, taskRefId: other.refId, taskName: 'Empty', components: [], taskLayout: { nodes: {}, annotations: [] } } : flow }
    const { engine, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio, view: { dataFlowTasks: [loadTask, other] } })
    engine.cameras.length = 0
    changeView({ activeTaskId: other.id })
    await vi.waitFor(async () => { await act(async () => {}); expect(engine.items).toHaveLength(0) })
    expect(engine.cameras).toEqual([{ x: 0, y: 0, scale: 1 }])
  })

  it('tells Column Lineage that the Data Flow opened is still loading, and that one could not be loaded', async () => {
    const other = task('{55555555-5555-4555-8555-555555555555}', 'Empty', 'DataFlow')
    let fail = (_error: Error) => {}
    const studio = { loadDataFlow: async ({ taskId }: { taskId: string }) => taskId === other.id ? new Promise((_, reject) => { fail = reject }) : flow }
    const { columnLineage, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio, view: { dataFlowTasks: [loadTask, other] } })
    expect(columnLineage.binding?.unread).toBeUndefined()
    changeView({ activeTaskId: other.id })
    await vi.waitFor(async () => { await act(async () => {}); expect(columnLineage.binding).toMatchObject({ unread: 'loading', components: [] }) })
    await act(async () => { fail(new Error('The package file is gone.')) })
    expect(columnLineage.binding).toMatchObject({ unread: 'failed', components: [] })
  })

  it('gives the keyboard to the surface that opens, when it was in the one that closes', async () => {
    const { host } = await mountDesigner('Control Flow', { ...nightly, executables: [...nightly.executables, loadTask] }, 3)
    const canvas = (name: string) => host.querySelector<HTMLElement>(`[aria-label="SSIS ${name} Canvas"]`)!
    const tab = (name: string) => [...host.querySelectorAll<HTMLElement>('.ssis-sub-tab')].find(item => item.textContent!.includes(name))!
    const open = (name: string) => act(async () => { tab(name).click() })
    canvas('Control Flow').focus()
    await open('Data Flow')
    expect(document.activeElement).toBe(canvas('Data Flow'))
    await open('Control Flow')
    expect(document.activeElement).toBe(canvas('Control Flow'))
    // One without a canvas has its tab.
    await open('Event Handlers')
    expect(document.activeElement).toBe(tab('Event Handlers'))
    // Focus elsewhere stays: on a tab, or in another panel.
    await open('Data Flow')
    expect(document.activeElement).toBe(tab('Event Handlers'))
    const other = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => other.remove())
    other.focus()
    await open('Control Flow')
    expect(document.activeElement).toBe(other)
  })

  it('says in the Event Handlers tab too that a small canvas has no minimap', async () => {
    const handler = { id: 'h', refId: 'Package.EventHandlers[OnError]', dtsId: '{h}', eventName: 'OnError', disabled: false, executables: [task('n', 'Notify', 'SendMail')], precedenceConstraints: [] }
    const { host, button, resize } = await mountDesigner('Control Flow', { ...nightly, eventHandlers: [handler] })
    const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => /Event Handlers/.test(item.getAttribute('aria-label') ?? item.textContent ?? ''))!
    await act(async () => { tab.click() })
    expect(button('Toggle Minimap').disabled).toBe(false)
    resize(243)
    expect(button('Toggle Minimap').disabled).toBe(true)
  })

  it('selects what is chosen in the list of Properties, in view, unless Properties is pinned', async () => {
    const line = (id: string, from: string, to: string) => ({ id, refId: id, dtsId: id, objectName: id, fromRefId: from, toRefId: to, value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false }) as const
    const inBox = (id: string): SsisExecutableDto => ({ ...task(id, id, 'ExecuteSql'), refId: `Package\\Box\\${id}` })
    const box: SsisExecutableDto = { ...task('box', 'Box', 'Sequence'), isContainer: true, executables: [inBox('c'), inBox('d')], precedenceConstraints: [line('inner', 'Package\\Box\\c', 'Package\\Box\\d')] }
    const handler = { id: 'eh', refId: 'Package.EventHandlers[OnError]', dtsId: 'eh', eventName: 'OnError', creationName: 'OnError', disabled: false, executables: [task('mail', 'Mail', 'SendMail')], precedenceConstraints: [], propertyExpressions: [], variables: [] } as unknown as SsisPackageGraphDto['eventHandlers'][number]
    const graph = {
      ...nightly, executables: [...nightly.executables, box], precedenceConstraints: [line('outer', 'Package\\Child', 'Package\\Prepare')], eventHandlers: [handler],
      layout: { ...nightly.layout, controlFlow: { nodes: { 'Package\\Child': saved(60, 80), 'Package\\Prepare': saved(1_400, 900), 'Package\\Box': { ...saved(2_600, 80), collapsed: true } }, annotations: [] } }
    } as SsisPackageGraphDto
    const { engine, properties } = await mountDesigner('Control Flow', graph, 3)
    const executable = (executableId: string) => ({ kind: 'executable', packageId, executableId, executableName: executableId }) as const
    const constraint = (constraintId: string) => ({ kind: 'constraint', packageId, constraintId, constraintName: constraintId }) as const
    const pick = (target: SsisPropertyTarget) => { engine.cameras.length = 0; act(() => properties.pick(target)) }
    const selection = () => [[...engine.selected], [...engine.lines]]
    const inView = (id: string) => { const item = engine.items.find(placed => placed.id === id)!, camera = engine.cameras.at(-1)!; return item.x + camera.x >= 0 && item.y + camera.y >= 0 && item.x + item.width + camera.x <= 320 && item.y + item.height + camera.y <= 240 }

    pick(executable('b'))
    expect(selection()).toEqual([['b'], []])
    expect(inView('b')).toBe(true)
    expect(properties.target).toMatchObject({ kind: 'executable', executableId: 'b' })
    pick(constraint('outer'))
    expect(selection()).toEqual([[], ['outer']])
    // Its two ends are too far apart to show both, so it is the line that is shown, not one of them.
    expect(showsMiddle(engine, 'outer')).toBe(true)
    // What a collapsed container hides stays hidden; the container is what comes into view.
    pick(executable('c'))
    expect(selection()).toEqual([['c'], []])
    expect(inView('box')).toBe(true)
    pick(constraint('inner'))
    expect(selection()).toEqual([[], ['inner']])
    expect(inView('box')).toBe(true)

    // The package is the empty canvas. A task of an event handler is on another surface, which is not opened.
    pick({ kind: 'package', packageId, packageName: 'Nightly' })
    expect(selection()).toEqual([[], []])
    pick(executable('b'))
    pick(executable('mail'))
    expect(selection()).toEqual([['b'], []])
    expect(properties.target).toMatchObject({ kind: 'executable', executableId: 'mail' })

    act(() => properties.setPinned(true))
    pick(executable('a'))
    expect(selection()).toEqual([['b'], []])
    expect(engine.cameras).toEqual([])
    expect([properties.target, properties.getSnapshot().pinned]).toEqual([executable('a'), true])
  })

  it('selects a component or path chosen in the list of Properties in the Data Flow that is shown', async () => {
    const path = { id: 'p', refId: 'p', name: 'Rows', startId: '', endId: '', sourceComponentId: 'a', sourceOutputId: '', sourceOutputName: '', targetComponentId: 'b', targetInputId: '', targetInputName: '', isErrorOutput: false, carriedLineageIds: [] }
    const far = { ...flow, paths: [path], taskLayout: { nodes: { [`${flowRef}\\a`]: saved(60, 80), [`${flowRef}\\b`]: saved(1_400, 900) }, annotations: [] } }
    const { engine, properties, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: async () => far } })
    const inFlow = { packageId, taskId: flowId }
    const pick = (target: SsisPropertyTarget) => { engine.cameras.length = 0; act(() => properties.pick(target)) }
    const selection = () => [[...engine.selected], [...engine.lines]]
    pick({ kind: 'dfComponent', ...inFlow, componentId: 'b', componentName: 'b' })
    expect(selection()).toEqual([['b'], []])
    expect(engine.cameras).toHaveLength(1)
    pick({ kind: 'dfPath', ...inFlow, pathId: 'p', pathName: 'Rows' })
    expect(selection()).toEqual([[], ['p']])
    expect(showsMiddle(engine, 'p')).toBe(true)
    // The empty Data Flow stands for its task.
    pick({ kind: 'executable', packageId, executableId: flowId, executableName: 'Load' })
    expect(selection()).toEqual([[], []])

    changeView({ active: false })
    pick({ kind: 'dfComponent', ...inFlow, componentId: 'b', componentName: 'b' })
    expect(selection()).toEqual([[], []])
  })

  it('offers the package\'s connections in Properties', async () => {
    const { properties, changeStudio } = await mountDesigner('Control Flow')
    const target = { kind: 'executable', packageId, executableId: 'a' } as Parameters<NonNullable<ReturnType<typeof properties.liveSource>>['describe']>[0]
    const source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const options = () => source.describe(target)!.find(item => item.label === 'Connection')!.options!.map(option => option.label)
    expect(options()).toEqual(['(None)', 'Child.dtsx'])

    // An open pane is told when one is added, and asks again.
    const told = vi.fn()
    cleanups.push(source.subscribe(told))
    changeStudio({ connectionsByProject: { [packageId]: [...connections, { ...connections[0]!, id: 'Other.dtsx', dtsId: '{Other.dtsx}', name: 'Other.dtsx' }] } })
    expect(told).toHaveBeenCalled()
    expect(options()).toEqual(['(None)', 'Child.dtsx', 'Other.dtsx'])
  })

  it('brings Column Lineage up for a column chosen in a Data Flow only until that is left', async () => {
    const { engine, columnLineage, button, unmount } = await mountDesigner('Data Flow')
    const { showSeq, revealSeq, shownFor } = columnLineage.getSnapshot()
    expect(shownFor).toEqual([packageId])
    for (const column of ['12', '__overflow__']) act(() => engine.options.dataFlow!.onClickColumnPill('a', column))
    // Not what a user asks for by name, which would keep the pane in front.
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: showSeq + 2, revealSeq, shownFor: [packageId] })
    // Closed with its toggle, it comes back with the next column, and that ends with the Data Flow too.
    act(() => button('Toggle Column Lineage Panel').click())
    act(() => engine.options.dataFlow!.onClickColumnPill('a', '12'))
    unmount()
    expect(columnLineage.getSnapshot()).toMatchObject({ closeSeq: 1, revealSeq, shownFor: [] })
  })

  it('brings Column Lineage up for a column even where its Data Flow was entered without it, and still lets go', async () => {
    const sessions = sessionStore()
    sessions.ensure(packageId, 'Nightly').dfShowLineagePanel = false
    const { engine, columnLineage, unmount } = await mountDesigner('Data Flow', nightly, 2, { sessions })
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: 0, shownFor: [] })
    act(() => engine.options.dataFlow!.onClickColumnPill('a', '12'))
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: 1, shownFor: [packageId] })
    unmount()
    expect(columnLineage.getSnapshot().shownFor).toEqual([])
  })

  it('brings Column Lineage up for the changes a metadata refresh finds, and not once the Data Flow is left', async () => {
    let finish = () => {}
    const planSchemaPropagation = () => new Promise(resolve => { finish = () => resolve({ plan: schemaPlan, dataFlow: flow }) })
    const refreshMetadata = async () => ({ ok: true, status: 'succeeded', engine: 'none', componentId: 'a', message: 'Refreshed', warnings: [], dataFlow: flow })
    const { engine, columnLineage, press, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio: { refreshMetadata, planSchemaPropagation } })
    const { showSeq, revealSeq } = columnLineage.getSnapshot()
    const refresh = async () => {
      act(() => engine.options.dataFlow!.onSelectComponents(new Set(['a'])))
      await press('Refresh Metadata')
      await press('Run Metadata Refresh')
    }
    await refresh()
    await act(async () => finish())
    expect(columnLineage.binding!.propagationPlan).toBe(schemaPlan)
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: showSeq + 1, revealSeq, shownFor: [packageId] })

    // Found after the user went on to the Control Flow, they wait for the way back.
    await refresh()
    changeView({ active: false })
    await act(async () => finish())
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: showSeq + 1, revealSeq, shownFor: [] })
    changeView({ active: true })
    expect(columnLineage.getSnapshot()).toMatchObject({ showSeq: showSeq + 2, revealSeq, shownFor: [packageId] })
  })

  it('forgets the packages that are gone in Column Lineage', () => {
    const store = new ColumnLineageStore()
    for (const id of ['gone', 'open']) store.show(id)
    store.prune(new Set(['open']))
    expect(store.getSnapshot().shownFor).toEqual(['open'])
    store.disposeAll()
    expect(store.getSnapshot().shownFor).toEqual([])
  })

  it('keeps Column Lineage once the user asks for it, by command or toggle, and follows their tab changes', () => {
    const shell = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(shell).toMatch(/if \(pane === 'columnLineage'\) lineagePane\.chosen\(\)\n\s*outerShellRef\.current\?\.reveal\(pane, options\)/)
    expect(shell).toMatch(/lineagePane\.chosen\(\)\n\s*outerShellRef\.current\?\.reveal\('columnLineage', \{ focus: true \}\)/)
    expect(shell).toMatch(/ssisPanes\.set\(each\(showing\), each\(location\)\)\n\s*lineagePane\.layoutChanged\(\)/)
  })
})

describe('an open editor with changes', () => {
  /** The studio's own list of unsaved documents and its questions, with `answers` for what the user picks. */
  const asking = (...answers: ('save' | 'discard' | 'cancel')[]) => {
    const asked: string[] = [], dirtyMap: SsisServiceHost['dirtyMap'] = new Map()
    let publish: (change: object) => void = () => {}
    let dirtyDocuments: readonly { readonly id: string }[] = []
    const host = {
      dirtyMap, isDisposed: () => false, getSnapshot: () => ({ dirtyDocuments }), patch: (change: object) => publish(change),
      syncDirtyList: () => { dirtyDocuments = [...dirtyMap.values()].map(entry => entry.doc); publish({ dirtyDocuments }) },
      api: { confirmClose: async (name: string) => { asked.push(name); return { ok: true, value: answers.shift() ?? 'cancel' } } }
    } as unknown as SsisServiceHost
    const dirty = new SsisDirtyAndPanelsController(host, () => {}, () => {})
    return {
      asked, dirty, ids: () => dirtyDocuments.map(doc => doc.id), bind: (next: typeof publish) => { publish = next },
      studio: {
        dirtyCloseGuard: dirty.dirtyCloseGuard, registerDirtyDocument: dirty.registerDirtyDocument.bind(dirty), markDocumentClean: dirty.markDocumentClean.bind(dirty),
        confirmPackageEditorsDirty: dirty.confirmPackageEditorsDirty.bind(dirty), onDidDiscardDirtyDocument: dirty.onDidDiscardDirtyDocument.bind(dirty)
      }
    }
  }
  const editors = () => [...document.querySelectorAll<HTMLElement>('.ssis-editor-modal')]
  const nameField = () => editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Name"], input[aria-label="Execute SQL Task Name"]')!
  const type = (value: string) => act(async () => {
    const field = nameField()
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const canvas = (host: HTMLElement) => getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
  const edit = (host: HTMLElement, id: string) => act(async () => { canvas(host).editSelected!(id) })
  const savedPackage = () => vi.fn(async (input: { readonly executables: readonly SsisExecutableDto[] }) => ({ ...nightly, executables: input.executables }))
  const flowOf = (id: string) => ({ ...flow, taskId: id, taskRefId: `Package\\${id}`, components: flow.components.map(item => ({ ...item, id: `${id}-${item.id}`, name: `${id}-${item.id}` })) })
  /** The backend knows a component by its RefId, so a renamed one comes back with another id. */
  const savedComponent = (item: { readonly id: string; readonly name: string }) => {
    const id = item.name === item.id ? item.id : `${flowRef}\\${item.name}`
    return { ...component(id, 'Sort'), refId: `${flowRef}\\${item.name}`, name: item.name }
  }
  const savedFlow = () => vi.fn(async (input: { readonly taskId: string; readonly components: readonly { readonly id: string; readonly name: string }[] }) => ({ dataFlow: { ...flowOf(input.taskId), components: input.components.map(item => savedComponent(item)) } }))

  it('counts as an unsaved package, whose Save applies it', async () => {
    const guard = asking(), savePackageGraph = savedPackage()
    const { host, properties } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph } })
    const save = () => host.querySelector<HTMLButtonElement>('button[title^="Save logical changes"]')!
    const isDirty = () => properties.liveSource(liveSourceKeyForPackage(packageId))!.isDirty()
    await edit(host, 'b')
    expect(save().disabled).toBe(true)
    expect(isDirty()).toBe(false)
    await type('Prepare Again')
    expect(save().disabled).toBe(false)
    expect(isDirty()).toBe(true)
    await act(async () => { save().click() })
    expect(guard.asked).toEqual([])
    expect(savePackageGraph.mock.calls[0]![0].executables.map(item => item.objectName)).toEqual(['Child', 'Prepare Again'])
    expect(editors()).toEqual([])
    expect(save().disabled).toBe(true)
  })

  it.each([
    ['Validate', 'validatePackage'],
    ['Run Package', 'startLocalExecution']
  ])('is asked about before %s', async (button, method) => {
    const guard = asking('cancel', 'save'), savePackageGraph = savedPackage(), start = vi.fn(async () => ({ supported: true, runId: 'run-1' }))
    const { host, press } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph, [method]: start } })
    await edit(host, 'b')
    await type('Prepare Again')
    await press(button)
    expect(guard.asked).toHaveLength(1)
    expect(start).not.toHaveBeenCalled()
    expect(savePackageGraph).not.toHaveBeenCalled()
    expect(host.querySelector('[role="tablist"][aria-label="Bottom dock views"]')).toBeNull()
    expect(nameField().value).toBe('Prepare Again')
    await press(button)
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(savePackageGraph.mock.calls[0]![0].executables[1]!.objectName).toBe('Prepare Again')
  })

  it.each(['Control Flow', 'Data Flow'] as const)('is asked about before an extension\'s editor opens from the %s, which gets the new name', async designer => {
    const guard = asking('cancel', 'save'), openRemoteExtensionEditor = vi.fn(async () => {}), openWinFormsEditor = vi.fn(async () => ({ supported: false, message: '' }))
    const { host, engine } = await mountDesigner(designer, nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, savePackageGraph: savedPackage(), saveDataFlow: savedFlow(), openRemoteExtensionEditor, openWinFormsEditor },
      snapshot: { workspace: { kind: 'standalone', name: 'Nightly.dtsx', displayLocation: 'Nightly.dtsx', trusted: true, projects: [], hostState: { supported: true, state: { status: 'stopped' } } } }
    })
    act(() => { if (designer === 'Data Flow') engine.options.dataFlow!.onSelectComponents(new Set(['b'])); else engine.options.onSelectNodes(new Set(['b'])) })
    await edit(host, 'b')
    await type('Renamed')
    const open = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"][aria-label="More actions"]')!.click() })
      await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Edit Extension Properties'))!.click() })
    }
    await open()
    expect(guard.asked).toHaveLength(1)
    expect(openRemoteExtensionEditor).not.toHaveBeenCalled()
    await open()
    await vi.waitFor(() => expect(openRemoteExtensionEditor).toHaveBeenCalledWith(expect.objectContaining(designer === 'Data Flow' ? { componentId: `${flowRef}\\Renamed`, componentName: 'Renamed' } : { taskName: 'Renamed' })))
    if (designer === 'Data Flow') return

    // The native editor asks in the same way.
    await edit(host, 'b')
    await type('Unapplied')
    await act(async () => { canvas(host).openWinFormsEditor!('b') })
    expect(guard.asked).toHaveLength(3)
    expect(openWinFormsEditor).not.toHaveBeenCalled()
  })

  it('stays open with its changes when its query opens in SQL Workbench', async () => {
    const guard = asking(), openInSqlWorkbench = vi.fn(async () => ({}))
    const connection = { ...connections[0]!, name: 'Dwh', id: 'Dwh', dtsId: '{Dwh}', kind: 'oledb', isSqlServerTarget: true, parsedFields: { server: 'dwh', database: 'Dwh' } }
    const { host, press } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, openInSqlWorkbench }, snapshot: { connectionsByProject: { [packageId]: [connection] } } })
    await edit(host, 'b')
    const pick = editors()[0]!.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      pick.value = [...pick.options].find(option => option.textContent?.includes('Dwh'))!.value
      pick.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await press('Open in SQL Workbench')
    expect(openInSqlWorkbench).toHaveBeenCalledTimes(1)
    expect(editors()).toHaveLength(1)
  })

  it('is asked about before its script is promoted, which then has the applied name', async () => {
    const guard = asking('cancel', 'save')
    vi.stubGlobal('varia', { ssisStudio: { inspectScriptTarget: async () => ({ ok: true, value: { externalized: true, tier: 'A', packages: [], sharedLibraries: [], isLinked: false, sourcePath: 'scripts/Print' } }) } })
    const { host, press } = await mountDesigner('Control Flow', { ...nightly, executables: [nightly.executables[0]!, task('s', 'Print', 'ScriptTask')] }, 2, { bind: guard.bind, studio: guard.studio })
    await edit(host, 's')
    await act(async () => {
      const field = editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Print Again')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press('Promote to Shared')
    expect(guard.asked).toHaveLength(1)
    expect(editors()).toHaveLength(1)
    await press('Promote to Shared')
    expect(editors()).toHaveLength(1)
    expect(editors()[0]!.tagName).toBe('FORM')
    expect([...editors()[0]!.querySelectorAll('input')].map(input => input.value)).toContain('Print_Again')
  })

  const scriptTask = task('s', 'Print', 'ScriptTask')
  const scripts = { ...nightly, executables: [nightly.executables[0]!, scriptTask] }
  const openScriptEditor = async (host: HTMLElement, id: string, text: string) => {
    await edit(host, id)
    await act(async () => {
      const field = editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"], input[aria-label="Script Component Name"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const stubInspection = () => vi.stubGlobal('varia', { ssisStudio: { inspectScriptTarget: async () => ({ ok: true, value: { externalized: true, tier: 'A', packages: [], sharedLibraries: [], isLinked: false, sourcePath: 'scripts/Print' } }) } })

  it.each(['Control Flow', 'Data Flow'] as const)('is asked about before Promote… and Edit Script… beside the %s, and closes for them without changes too', async designer => {
    const guard = asking('cancel', 'save', 'cancel', 'save'), openScript = vi.fn(async () => {}), ensureScriptExternalized = vi.fn(async () => ({ sourcePath: 'scripts/Print' }))
    stubInspection()
    const scriptFlow = { ...flow, components: [component('s', 'ScriptComponent'), component('b', 'Aggregate')] }
    const { host, engine, press } = await mountDesigner(designer, scripts, 2, {
      bind: guard.bind, studio: { ...guard.studio, savePackageGraph: savedPackage(), loadDataFlow: async () => scriptFlow, saveDataFlow: async (input: { readonly components: readonly { readonly id: string; readonly name: string }[] }) => ({ dataFlow: { ...scriptFlow, components: scriptFlow.components.map((item, index) => ({ ...item, name: input.components[index]!.name })) } }), openScript, ensureScriptExternalized }
    })
    act(() => { if (designer === 'Data Flow') engine.options.dataFlow!.onSelectComponents(new Set(['s'])); else engine.options.onSelectNodes(new Set(['s'])) })
    const bar = (name: string) => act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.ssis-selection-hud button')].find(button => button.textContent === name)!.click() })
    const promotion = () => editors().find(item => item.tagName === 'FORM')
    await openScriptEditor(host, 's', 'Print Again')
    await bar('Promote…')
    expect(guard.asked).toHaveLength(1)
    expect(promotion()).toBeUndefined()
    expect(editors()).toHaveLength(1)
    await bar('Promote…')
    expect(editors()).toHaveLength(1)
    expect([...promotion()!.querySelectorAll('input')].map(input => input.value)).toContain('Print_Again')
    await press('Cancel')
    expect(editors()).toEqual([])

    await openScriptEditor(host, 's', 'Print Twice')
    await bar('Edit Script…')
    expect(guard.asked).toHaveLength(3)
    expect(ensureScriptExternalized).not.toHaveBeenCalled()
    await bar('Edit Script…')
    await vi.waitFor(() => expect(openScript).toHaveBeenCalledWith(expect.objectContaining({ scriptName: 'Print Twice' }), expect.anything()))
    expect(editors()).toEqual([])

    // One without changes holds the script as it was before, so it does not stay behind either.
    await edit(host, 's')
    expect(editors()).toHaveLength(1)
    await bar('Promote…')
    expect(guard.asked).toHaveLength(4)
    expect(editors()).toEqual([promotion()])
  })

  it.each(['Control Flow', 'Data Flow'] as const)('is asked about before its script is detached in the %s, and saved first so that the file has its changes', async designer => {
    const guard = asking('cancel', 'save'), order: string[] = [], projectId = 'project'
    stubInspection()
    const project = { id: projectId, name: 'Etl', relativePath: 'Etl.dtproj', state: 'loaded', trusted: true, packages: [{ id: packageId, name: 'Nightly.dtsx', relativePath: 'Nightly.dtsx' }], connectionManagers: [], parameters: [] }
    let onDisk: SsisPackageGraphDto = { ...scripts, projectId } as SsisPackageGraphDto
    let flowOnDisk = { ...flow, components: [component('s', 'ScriptComponent'), component('b', 'Aggregate')] }
    const workspace = { kind: 'solution', solutionId: 'solution', name: 'Etl.sln', displayLocation: 'Etl.sln', trusted: true, projects: [project], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } }
    const { host } = await mountDesigner(designer, onDisk, 2, {
      bind: guard.bind, snapshot: { workspace, workspaces: [workspace] }, view: designer === 'Data Flow' ? { packageGraph: onDisk } : { projectId },
      studio: {
        ...guard.studio, loadPackageGraph: async () => onDisk, loadDataFlow: async () => flowOnDisk,
        savePackageGraph: async (input: { readonly executables: readonly SsisExecutableDto[] }) => { order.push('save'); return onDisk = { ...onDisk, executables: input.executables } },
        saveDataFlow: async (input: { readonly components: readonly { readonly name: string }[] }) => { order.push('save'); flowOnDisk = { ...flowOnDisk, components: flowOnDisk.components.map((item, index) => ({ ...item, name: input.components[index]!.name })) }; return { dataFlow: flowOnDisk } },
        detachSharedScript: async () => { order.push('detach'); return { newSourcePath: 'scripts/Print' } }
      }
    })
    const detach = () => act(async () => { canvas(host).detachScriptToLocalCopy!('s') })
    await openScriptEditor(host, 's', 'Print Again')
    await detach()
    expect(guard.asked).toHaveLength(1)
    expect(order).toEqual([])
    expect(editors()).toHaveLength(1)
    await detach()
    await vi.waitFor(() => expect(order).toEqual(['save', 'detach']))
    expect(editors()).toEqual([])
    expect((designer === 'Data Flow' ? flowOnDisk.components[0]!.name : onDisk.executables[1]!.objectName)).toBe('Print Again')
  })

  it('is asked about when another task or constraint takes its place, and stays on Cancel', async () => {
    const guard = asking('cancel', 'save', 'discard'), savePackageGraph = savedPackage()
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '', logicalAnd: true, disabled: false }
    const { host } = await mountDesigner('Control Flow', { ...nightly, executables: [task('a', 'Child', 'SendMail'), nightly.executables[1]!], precedenceConstraints: [constraint] } as SsisPackageGraphDto, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph } })
    await edit(host, 'b')
    await type('Prepare Again')
    // The same task again only brings its editor forward.
    await edit(host, 'b')
    expect(guard.asked).toEqual([])
    expect(nameField().value).toBe('Prepare Again')

    await edit(host, 'a')
    expect(guard.asked).toHaveLength(1)
    expect(nameField().value).toBe('Prepare Again')

    await edit(host, 'a')
    expect(nameField().value).toBe('Child')
    expect(guard.ids()).toEqual([`pkg:${packageId}`])

    // The constraint is read after that change, so it follows the renamed task.
    await type('Dropped')
    await act(async () => { canvas(host).editSelected!(undefined, 'pc') })
    expect(guard.asked).toHaveLength(3)
    expect(editors()).toHaveLength(1)
    expect(editors()[0]!.textContent).toContain('Prepare Again')
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save logical changes"]')!.click() })
    expect(savePackageGraph.mock.calls[0]![0].executables.map(item => item.objectName)).toEqual(['Child', 'Prepare Again'])
  })

  it('goes to the Data Flow it was opened from, and Save Data Flow writes that and the one on screen', async () => {
    const guard = asking(), saveDataFlow = savedFlow()
    const tasks = ['A', 'B', 'C'].map(id => ({ ...task(id, id, 'DataFlow') }))
    const { host, engine, changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async (input: { readonly taskId: string }) => flowOf(input.taskId) }, view: { dataFlowTasks: tasks, activeTaskId: 'A' }
    })
    const show = async (id: string) => {
      changeView({ activeTaskId: id })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(`${id}-a`) })
    }
    const save = () => host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!
    expect(engine.items[0]!.id).toBe('A-a')
    // A change of its own in C, which Save Data Flow elsewhere leaves alone.
    await show('C')
    await edit(host, 'C-a')
    await type('Changed in C')
    await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids()[0]!) })
    expect(guard.ids()).toEqual([`df:${packageId}:C`])

    await show('A')
    await edit(host, 'A-a')
    await type('Changed in A')
    await show('B')
    expect(save().disabled).toBe(false)
    await act(async () => { save().click() })
    await vi.waitFor(() => expect(guard.ids()).toEqual([`df:${packageId}:C`]))
    expect(saveDataFlow.mock.calls.map(([input]) => [input.taskId, input.components[0]!.name])).toEqual([['A', 'Changed in A'], ['B', 'B-a']])
    expect(editors()).toEqual([])
  })

  it('of a component is asked about when another component takes its place', async () => {
    const guard = asking('cancel', 'discard')
    const { host } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: guard.studio })
    await edit(host, 'a')
    await type('Sorted')
    await edit(host, 'b')
    expect(nameField().value).toBe('Sorted')
    await edit(host, 'b')
    expect(guard.asked).toHaveLength(2)
    expect(nameField().value).toBe('b')
    expect(guard.ids()).toEqual([])
  })

  it('keeps what the Properties pane and the canvas changed on its task meanwhile', async () => {
    const guard = asking(), savePackageGraph = savedPackage()
    const { host, properties } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph } })
    const source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const target = { kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' } as const
    const saveIt = async () => {
      await act(async () => { await source.save() })
      expect(editors()).toEqual([])
      return savePackageGraph.mock.lastCall![0].executables[1]!
    }
    await edit(host, 'b')
    await type('Prepare Again')
    act(() => { source.apply(target, 'exec:description', 'From the pane') })
    expect(await saveIt()).toMatchObject({ objectName: 'Prepare Again', description: 'From the pane' })

    await edit(host, 'b')
    await act(async () => {
      const field = editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Task Description"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'From the editor')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { source.apply(target, 'exec:objectName', 'Renamed outside') })
    expect(await saveIt()).toMatchObject({ objectName: 'Renamed outside', refId: 'Package\\Renamed outside', description: 'From the editor' })
  })

  it.each(['task', 'constraint', 'component'] as const)('of a %s shows it as it is now when opened again without changes, and keeps that', async kind => {
    const guard = asking(), savePackageGraph = savedPackage(), saveDataFlow = savedFlow(), inFlow = kind === 'component'
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '', logicalAnd: true, disabled: false }
    const { host, properties } = await mountDesigner(inFlow ? 'Data Flow' : 'Control Flow', { ...nightly, precedenceConstraints: [constraint] } as SsisPackageGraphDto, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph, saveDataFlow } })
    const open = () => act(async () => { canvas(host).editSelected!(kind === 'task' ? 'b' : inFlow ? 'a' : undefined, kind === 'constraint' ? 'pc' : undefined) })
    await open()
    act(() => {
      if (kind === 'constraint') canvas(host).setConstraintValue!('Failure', 'pc')
      else if (inFlow) properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:description', 'From the pane')
      else properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' }, 'exec:description', 'From the pane')
    })
    await open()
    expect(editors()).toHaveLength(1)
    expect(guard.asked).toEqual([])
    const fields = () => [...editors()[0]!.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')]
    expect(fields().map(field => field.value)).toContain(kind === 'constraint' ? 'Failure' : 'From the pane')
    if (kind === 'constraint') {
      const pick = fields().find(field => [...(field as HTMLSelectElement).options ?? []].some(option => option.value === 'ExpressionAndConstraint'))!
      await act(async () => {
        pick.value = 'ExpressionOrConstraint'
        pick.dispatchEvent(new Event('change', { bubbles: true }))
      })
    } else await type('Sorted')
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save "][title*="(Ctrl+S)"]')!.click() })
    expect(editors()).toEqual([])
    const saved = inFlow ? saveDataFlow.mock.lastCall![0].components[0] : savePackageGraph.mock.lastCall![0]
    if (kind === 'constraint') expect((saved as unknown as SsisPackageGraphDto).precedenceConstraints[0]).toMatchObject({ value: 'Failure', evalOp: 'ExpressionOrConstraint' })
    else expect(inFlow ? saved : (saved as unknown as SsisPackageGraphDto).executables[1]).toMatchObject({ [inFlow ? 'name' : 'objectName']: 'Sorted', description: 'From the pane' })
  })

  it('of a component keeps what changed on it meanwhile, also when the Data Flow Task gets another name', async () => {
    const guard = asking(), saveDataFlow = savedFlow()
    const inTask = flow.components.map(item => ({ ...item, id: item.refId }))
    const { host, properties, changeView } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async () => ({ ...flow, components: inTask }) } })
    await edit(host, `${flowRef}\\a`)
    await type('Sorted')
    const source = properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!
    act(() => { source.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: `${flowRef}\\a`, componentName: 'a' }, 'dfComp:description', 'From the pane') })
    changeView({ dataFlowTasks: [{ ...loadTask, objectName: 'Load all', refId: 'Package\\Load all' }] })
    await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('ssis-editor:'))!) })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    expect(saveDataFlow.mock.lastCall![0].components[0]).toMatchObject({ name: 'Sorted', refId: 'Package\\Load all\\Sorted', description: 'From the pane' })
  })

  /** A script `s` that reads column Id of the source `a`, and can read Total. */
  const readingFlow = () => {
    const outRef = `${flowRef}\\a.Outputs[Out]`, inRef = `${flowRef}\\s.Inputs[In]`, id = (name: string) => `${outRef}.Columns[${name}]`
    const column = (name: string) => ({
      lineageId: id(name), name, dataType: 'i4', formattedType: 'i4', componentId: 'a', componentName: 'a', originComponentId: 'a', originComponentName: 'a', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    })
    const source: SsisDataFlowComponentDto = {
      ...component('a', 'OleDbSource'), role: 'Source', columns: ['Id', 'Total'].map(column), outputs: [{ id: outRef, refId: outRef, name: 'Out', isErrorOut: false, columnCount: 2 }], inputDetails: [],
      outputDetails: [{ id: outRef, refId: outRef, name: 'Out', isErrorOut: false, externalMetadataColumns: [], outputColumns: ['Id', 'Total'].map(name => ({ id: id(name), refId: id(name), lineageId: id(name), name, dataType: 'i4' })) }]
    }
    const script: SsisDataFlowComponentDto = {
      ...component('s', 'ScriptComponent'), inputs: [{ id: inRef, refId: inRef, name: 'In', isErrorOut: false, columnCount: 1 }], outputDetails: [],
      inputDetails: [{ id: inRef, refId: inRef, name: 'In', externalMetadataColumns: [], inputColumns: [{ id: `${inRef}.Columns[Id]`, refId: `${inRef}.Columns[Id]`, lineageId: id('Id'), name: 'Id', dataType: 'i4', usageType: 'readOnly' }] }]
    }
    const path = {
      id: 'p', refId: 'p', name: 'Out', startId: outRef, endId: inRef, sourceComponentId: 'a', sourceOutputId: outRef, sourceOutputName: 'Out', targetComponentId: 's', targetInputId: inRef, targetInputName: 'In',
      isErrorOutput: false, carriedLineageIds: [id('Id'), id('Total')]
    }
    return { source, script, path, id }
  }
  const includeTotal = async () => {
    await act(async () => { [...editors()[0]!.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent!.includes('Input Columns'))!.click() })
    await act(async () => { editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Include upstream column Total"]')!.click() })
  }

  // The second name starts with the source's own and a dot, which makes it no part of the source.
  it.each(['s', 'a.v2'])('of a component (%s) reads a column by the name its source has now, when that was renamed meanwhile', async name => {
    const guard = asking(), saveDataFlow = savedFlow(), { source, script, path, id } = readingFlow()
    const reader = { ...withComponentRefId(script, `${flowRef}\\${name}`), name }
    const { host, properties } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async () => ({ ...flow, components: [source, reader], paths: [{ ...path, endId: reader.inputs[0]!.id, targetInputId: reader.inputs[0]!.id }] }) } })
    await edit(host, 's')
    await includeTotal()
    act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:name', 'Orders') })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const saved = saveDataFlow.mock.lastCall![0].components[1] as unknown as SsisDataFlowComponentDto
    expect(saved.refId).toBe(reader.refId)
    expect(saved.inputDetails![0]!.refId).toBe(reader.inputs[0]!.refId)
    expect(saved.inputDetails![0]!.inputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(column => id(column).replace('\\a.', '\\Orders.')))
  })

  it('of a component changes that one where the package gives its components no RefIds', async () => {
    const guard = asking(), saveDataFlow = savedFlow(), { source, script, path, id } = readingFlow()
    const components = [script, source].map(item => ({ ...item, refId: '' }))
    const { host } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async () => ({ ...flow, components, paths: [path] }) } })
    await edit(host, 's')
    await includeTotal()
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const [savedScript, savedSource] = saveDataFlow.mock.lastCall![0].components as unknown as readonly SsisDataFlowComponentDto[]
    expect(savedScript).toMatchObject({ id: 's', name: 's' })
    expect(savedScript!.inputDetails![0]!.inputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(id))
    expect(savedSource).toMatchObject({ id: 'a', name: 'a', inputDetails: [], outputDetails: source.outputDetails })
    expect(savedSource!.properties).toEqual(source.properties)
  })

  it.each(['Data Flow', 'Control Flow'] as const)('in the %s still finds its item after a save under another name', async designer => {
    const guard = asking('save'), saveDataFlow = savedFlow(), savePackageGraph = savedPackage()
    const { host, properties } = await mountDesigner(designer, nightly, 2, { bind: guard.bind, studio: { ...guard.studio, saveDataFlow, savePackageGraph } })
    const inFlow = designer === 'Data Flow', id = inFlow ? 'a' : 'b'
    await edit(host, id)
    act(() => {
      if (inFlow) properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: id, componentName: id }, 'dfComp:name', 'Renamed')
      else properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: id, executableName: 'Prepare' }, 'exec:objectName', 'Renamed')
    })
    const save = () => act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save "][title*="(Ctrl+S)"]')!.click() })
    await save()
    const names = () => inFlow ? saveDataFlow.mock.lastCall![0].components.map(item => item.name) : savePackageGraph.mock.lastCall![0].executables.map(item => item.objectName)
    expect(names()).toContain('Renamed')
    expect(editors()).toHaveLength(1)

    await type('Typed later')
    if (inFlow) {
      // The component has another id now, but its editor is still the one that is open.
      await edit(host, `${flowRef}\\Renamed`)
      expect(guard.asked).toEqual([])
      expect(nameField().value).toBe('Typed later')
    }
    await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(true) })
    expect(editors()).toEqual([])
    await save()
    expect(names()).toContain('Typed later')
    expect(names()).not.toContain('Renamed')
  })

  it.each([
    ['task', 'Control Flow', 'b', undefined],
    ['constraint', 'Control Flow', undefined, 'pc'],
    ['component', 'Data Flow', 'b', undefined]
  ] as const)('of a deleted %s is not taken for saved, and can be applied once that is back', async (kind, designer, id, constraintId) => {
    const guard = asking('save', 'save', 'save')
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '', logicalAnd: true, disabled: false }
    const { host } = await mountDesigner(designer, { ...nightly, precedenceConstraints: [constraint] } as SsisPackageGraphDto, 2, { bind: guard.bind, studio: guard.studio })
    await act(async () => { canvas(host).editSelected!(id, constraintId) })
    if (kind === 'constraint') {
      await act(async () => {
        const pick = editors()[0]!.querySelector<HTMLSelectElement>('select')!
        pick.focus()
        pick.value = [...pick.options].find(option => !option.selected)!.value
        pick.dispatchEvent(new Event('change', { bubbles: true }))
      })
    } else await type('Lost text')
    await act(async () => { canvas(host).deleteSelection!(id, constraintId) })
    const close = () => act(async () => guard.dirty.confirmPackageEditorsDirty(packageId))
    expect(await close()).toBe(false)
    expect(editors()).toHaveLength(1)
    expect(editors()[0]!.querySelector('[role="alert"]')?.textContent).toContain(`This ${kind} is no longer on the canvas.`)

    // The save took the field's text, and the focus with it: either way out of the message gives that back.
    const field = kind === 'constraint' ? editors()[0]!.querySelector('select') : nameField()
    expect(document.activeElement?.textContent).toBe('Keep Editing')
    await act(async () => { (document.activeElement as HTMLElement).click() })
    expect(editors()[0]!.querySelector('[role="alert"]')).toBeNull()
    expect(document.activeElement).toBe(field)
    expect(await close()).toBe(false)
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(editors()[0]!.querySelector('[role="alert"]')).toBeNull()
    expect(document.activeElement).toBe(field)

    await act(async () => { canvas(host).undo!() })
    expect(await close()).toBe(true)
    expect(editors()).toEqual([])
    if (kind !== 'constraint') {
      await edit(host, id!)
      expect(nameField().value).toBe('Lost text')
    }
  })

  it.each(['Control Flow', 'Data Flow'] as const)('in the %s can take back what it applied when the script could not be opened', async designer => {
    const guard = asking()
    let fails = true
    const failing = <T,>(save: (input: T) => Promise<unknown>) => vi.fn(async (input: T) => { if (fails) throw new Error('Read-only'); return save(input) })
    const savePackageGraph = failing(async (input: { readonly executables: readonly SsisExecutableDto[] }) => ({ ...scripts, executables: input.executables }))
    const scriptFlow = { ...flow, components: [component('s', 'ScriptComponent'), component('b', 'Aggregate')] }
    const saveDataFlow = failing(async (input: { readonly components: readonly { readonly name: string }[] }) => ({ dataFlow: { ...scriptFlow, components: scriptFlow.components.map((item, index) => ({ ...item, name: input.components[index]!.name })) } }))
    stubInspection()
    const { host, press, properties } = await mountDesigner(designer, scripts, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph, saveDataFlow, loadDataFlow: async () => scriptFlow } })
    const inFlow = designer === 'Data Flow', name = inFlow ? 's' : 'Print'
    const field = (label: string) => editors()[0]!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const retype = (label: string, text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(label), text)
      field(label).dispatchEvent(new Event('input', { bubbles: true }))
    })
    const label = inFlow ? 'Script Component Name' : 'Script Task Name'
    await openScriptEditor(host, 's', 'Renamed')
    // Changed beside the editor, which neither apply may undo.
    act(() => {
      if (inFlow) properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 's', componentName: 's' }, 'dfComp:description', 'From the pane')
      else properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 's', executableName: 'Print' }, 'exec:description', 'From the pane')
    })
    await press('Apply & Edit Script')
    expect(editors()).toHaveLength(1)
    expect(editors()[0]!.textContent).toContain('Fix the save error and try again.')

    // The other view starts from what was applied too.
    await press('Properties Grid')
    expect([...editors()[0]!.querySelectorAll('input')].map(input => input.value)).toContain('Renamed')
    await press('Native View')
    expect(field(label).value).toBe('Renamed')

    await retype(label, name)
    fails = false
    await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('ssis-editor:'))!) })
    expect(editors()).toEqual([])
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save "][title*="(Ctrl+S)"]')!.click() })
    const saved = inFlow ? saveDataFlow.mock.lastCall![0].components[0] : savePackageGraph.mock.lastCall![0].executables[1]
    expect(saved).toMatchObject({ [inFlow ? 'name' : 'objectName']: name, description: 'From the pane' })
  })

  const later = () => {
    let finish = () => {}
    const done = new Promise<void>(resolve => { finish = resolve })
    return { done, finish: () => act(async () => { finish() }) }
  }
  const typeIn = (label: string, text: string) => act(async () => {
    const field = editors()[0]!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const scriptFlow = { ...flow, components: [component('s', 'ScriptComponent'), component('b', 'Aggregate')] }
  const scriptStudio = () => ({
    savePackageGraph: savedPackage(), loadDataFlow: async () => scriptFlow, ensureScriptExternalized: async () => ({ sourcePath: 'scripts/Print' }),
    saveDataFlow: async (input: { readonly components: readonly { readonly name: string }[] }) => ({ dataFlow: { ...scriptFlow, components: scriptFlow.components.map((item, index) => ({ ...item, name: input.components[index]!.name })) } })
  })

  it.each([
    ['Control Flow', 'nowhere'], ['Control Flow', 'the same editor'], ['Control Flow', 'another editor'],
    ['Data Flow', 'nowhere'], ['Data Flow', 'the same editor'], ['Data Flow', 'another editor']
  ] as const)('of the %s closes when its script opens late unless it would take text with it, typed since in: %s', async (designer, where) => {
    const guard = asking(), opening = later(), openScript = vi.fn(() => opening.done)
    stubInspection()
    const graph = { ...nightly, executables: [scriptTask, nightly.executables[1]!] }
    const { host, press } = await mountDesigner(designer, graph, 2, { bind: guard.bind, studio: { ...guard.studio, ...scriptStudio(), openScript } })
    const label = designer === 'Data Flow' ? 'Script Component Name' : 'Script Task Name'
    await openScriptEditor(host, 's', 'Print Again')
    await press('Apply & Edit Script')
    await vi.waitFor(() => expect(openScript).toHaveBeenCalledTimes(1))
    expect(guard.ids().filter(id => id.startsWith('ssis-editor:'))).toEqual([])
    if (where === 'the same editor') await typeIn(label, 'Typed since')
    else if (where === 'another editor') {
      await edit(host, 'b')
      await type('Typed since')
    }
    await opening.finish()
    expect(guard.asked).toEqual([])
    if (where === 'nowhere') return expect(editors()).toEqual([])
    expect(editors()).toHaveLength(1)
    expect([...editors()[0]!.querySelectorAll('input')].map(input => input.value)).toContain('Typed since')
    expect(guard.ids().filter(id => id.startsWith('ssis-editor:'))).toHaveLength(1)
  })

  it.each([
    ['Control Flow', 'Apply'], ['Control Flow', 'Apply & Edit Script'], ['Data Flow', 'Apply'], ['Data Flow', 'Apply & Edit Script']
  ] as const)('of the %s applies with %s what was typed while the script references were saved', async (designer, button) => {
    const guard = asking(), saving = later(), update = vi.fn(() => saving.done.then(() => ({ ok: true, value: {} })))
    stubInspection()
    ;(window as unknown as { varia: { ssisStudio: object } }).varia.ssisStudio = { ...(window as unknown as { varia: { ssisStudio: object } }).varia.ssisStudio, updateScriptManifestReferences: update }
    const { host } = await mountDesigner(designer, { ...nightly, executables: [scriptTask, nightly.executables[1]!] }, 2, { bind: guard.bind, studio: { ...guard.studio, ...scriptStudio(), openScript: async () => {} } })
    const label = designer === 'Data Flow' ? 'Script Component Name' : 'Script Task Name'
    await openScriptEditor(host, 's', 'Print Again')
    const tab = (name: string) => act(async () => { [...editors()[0]!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(item => item.textContent?.includes(name))!.click() })
    await tab('References')
    await typeIn('NuGet Package ID', 'Newtonsoft.Json')
    await typeIn('NuGet Package Version', '13.0.3')
    await act(async () => { [...editors()[0]!.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Add')!.click() })
    await tab('Script')
    await act(async () => { [...editors()[0]!.querySelectorAll('button')].filter(item => item.textContent?.trim().startsWith(button)).at(button === 'Apply' ? 0 : -1)!.click() })
    expect(update).toHaveBeenCalledTimes(1)
    await typeIn(label, 'Typed since')
    await saving.finish()
    await vi.waitFor(() => expect(editors()).toEqual([]))
    await edit(host, 's')
    expect(editors()[0]!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.value).toBe('Typed since')
  })

  it('of a component is applied once its deleted Data Flow Task is back, also with another one on screen', async () => {
    const guard = asking('save', 'save', 'save')
    const tasks = ['A', 'B'].map(id => task(id, id, 'DataFlow'))
    let reads: 'works' | 'fails' = 'works'
    const { host, changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, view: { dataFlowTasks: tasks, activeTaskId: 'A' },
      studio: { ...guard.studio, loadDataFlow: async (input: { readonly taskId: string }) => { if (reads === 'fails') throw new Error('Locked'); return flowOf(input.taskId) } }
    })
    const show = async (id: string) => {
      changeView({ activeTaskId: id })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(`${id}-a`) })
    }
    const close = () => act(async () => guard.dirty.confirmPackageEditorsDirty(packageId))
    await edit(host, 'A-a')
    await type('Changed in A')
    await show('B')
    changeView({ dataFlowTasks: [tasks[1]!] })
    expect(await close()).toBe(false)
    expect(editors()[0]!.querySelector('[role="alert"]')?.textContent).toContain('no longer on the canvas')

    // The task is back, but its Data Flow cannot be read: undoing would not help.
    reads = 'fails'
    changeView({ dataFlowTasks: [...tasks] })
    await act(async () => {})
    expect(await close()).toBe(false)
    expect(editors()[0]!.querySelector('[role="alert"]')?.textContent).toContain('The Data Flow of this component is not loaded.')

    reads = 'works'
    changeView({ dataFlowTasks: [...tasks] })
    await act(async () => {})
    expect(await close()).toBe(true)
    expect(editors()).toEqual([])
    expect(guard.ids()).toEqual([`df:${packageId}:A`])
    await show('A')
    await edit(host, 'A-a')
    expect(nameField().value).toBe('Changed in A')
  })

  it('of a component outlives the only Data Flow Task, asks on close, and is applied once that is back', async () => {
    const guard = asking('cancel', 'save', 'save')
    const { host, changeView } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async () => flowOf(flowId) } })
    const id = `${flowId}-a`, close = () => act(async () => guard.dirty.confirmPackageEditorsDirty(packageId))
    await edit(host, id)
    await type('Typed before')
    const field = nameField()
    changeView({ dataFlowTasks: [], activeTaskId: null })
    await act(async () => {})
    expect(host.textContent).toContain('No Data Flow Tasks Yet')
    expect(nameField()).toBe(field)
    expect(field.value).toBe('Typed before')
    expect(await close()).toBe(false)
    expect(await close()).toBe(false)
    expect(guard.asked).toHaveLength(2)
    expect(editors()[0]!.querySelector('[role="alert"]')?.textContent).toContain('no longer on the canvas')

    changeView({ dataFlowTasks: [loadTask], activeTaskId: flowId })
    await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]?.id).toBe(id) })
    expect(nameField()).toBe(field)
    expect(field.value).toBe('Typed before')
    expect(await close()).toBe(true)
    expect(editors()).toEqual([])
    expect(guard.ids()).toEqual([`df:${packageId}:${flowId}`])
    await edit(host, id)
    expect(nameField().value).toBe('Typed before')
  })

  it('of a Script Component offers no promotion while the package has no Data Flow Task', async () => {
    const guard = asking()
    stubInspection()
    const { host, changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async () => ({ ...flow, components: [component('s', 'ScriptComponent'), component('b', 'Aggregate')] }) }
    })
    const promote = () => [...editors()[0]!.querySelectorAll('button')].some(button => button.textContent?.includes('Promote to Shared'))
    await edit(host, 's')
    expect(promote()).toBe(true)
    changeView({ dataFlowTasks: [], activeTaskId: null })
    expect(editors()).toHaveLength(1)
    expect(promote()).toBe(false)
  })
})
