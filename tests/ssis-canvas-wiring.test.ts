// @vitest-environment happy-dom
// What the two SSIS designers hand to their canvas, Toolbox, menus and Properties; the rules themselves have tests of their own.
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { packageLinks } from './fixtures/package-links'
import { packageLinkedMessage, typedValueWaitsMessage } from '../src/renderer/src/ssis-studio/services/package-link-lock'
import type { SsisDataFlowComponentDto, SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'
import { applyOleDbSourceConfig, parseOleDbSourceConfig } from '../src/shared/ssis-studio/editor-codecs'
import { scopeItemsAround, scopePosition } from '../src/shared/ssis-studio/expression-scope'
import type { SsisPackageScopeView } from '../src/shared/ssis-studio/expressions'
import type { SsisExecutableDto, SsisNodeGeometryDto, SsisPackageGraphDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import type { SsisPropertyTarget } from '../src/shared/ssis-studio/properties'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { windows } from '../src/renderer/src/core/windows'
import { DocumentService } from '../src/renderer/src/services/documents'
import { FileService } from '../src/renderer/src/services/files'
import type { MenuTarget } from '../src/renderer/src/menus/targets'
import type { Camera, Rect } from '../src/renderer/src/plans/geometry'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import SsisPropertiesPane from '../src/renderer/src/ssis-studio/properties/SsisPropertiesPane'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import type { SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { PackageDesignerSessionStore, type PackageDesignerStoreHost } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import { minimapVisibilityStore } from '../src/renderer/src/ssis-studio/canvas/minimap-visibility'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { CANVAS_TOP_INSET } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'
import { withComponentRefId } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { SsisDirtyAndPanelsController } from '../src/renderer/src/ssis-studio/services/dirty-and-panels'
import type { SsisServiceHost } from '../src/renderer/src/ssis-studio/services/types'
import { liveSourceKeyForDataFlow, liveSourceKeyForPackage, SsisPropertiesStore } from '../src/renderer/src/ssis-studio/properties/properties-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface Placed extends Rect { readonly id: string }
interface Line { readonly id: string; readonly mid: { readonly x: number; readonly y: number } }
interface FakeEngine { readonly options: SsisCanvasOptions; drawn: readonly Line[]; items: readonly Placed[]; selected: ReadonlySet<string>; lines: ReadonlySet<string>; readonly cameras: Camera[]; readonly runReveals: number; readonly redraws: number; readonly fits: number; readonly revealPending: boolean; readonly runActive: boolean; readonly statuses?: Readonly<Record<string, string>>; readonly heat?: unknown; readonly dropContainer: string | null }
const engines = vi.hoisted((): FakeEngine[] => [])
/** While `held`, a canvas is not laid out, like that of a tab in the background. `release` shows it. */
const layout = vi.hoisted(() => ({ held: false, waiting: [] as (() => void)[] }))
const release = () => act(async () => { layout.held = false; for (const start of layout.waiting.splice(0)) start() })
vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => ({
  SsisCanvasEngine: class {
    items: readonly Placed[]
    selected: ReadonlySet<string> = new Set()
    lines: ReadonlySet<string> = new Set()
    drawn: readonly Line[] = []
    readonly cameras: Camera[] = []
    runReveals = 0
    redraws = 0
    fits = 0
    revealPending = false
    runActive = false
    statuses?: Readonly<Record<string, string>>
    heat?: unknown
    dropContainer: string | null = null
    ready = !layout.held
    constructor(readonly options: SsisCanvasOptions) {
      this.items = options.dataFlow?.scene.components ?? options.scene.nodes
      this.selected = options.dataFlow?.selectedComponents ?? options.selectedNodes
      this.statuses = options.nodeExecutionStatuses
      this.heat = options.dataFlow ? options.dataFlow.heatMapMetrics : options.heatMapMetrics
      engines.push(this)
      const start = () => { this.ready = true; options.onInitialized?.() }
      if (layout.held) layout.waiting.push(start)
      else queueMicrotask(start)
    }
    isReady() { return this.ready }
    canDraw() { return true }
    colors() {}
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 320, height: 240 } }
    setCamera(camera: Camera) { this.cameras.push(camera) }
    revealNextRunningTask() { this.runReveals++; this.revealPending = true }
    setDropContainer(id: string | null) { this.dropContainer = id }
    clientToWorld(x: number, y: number) { return { x, y } }
    cancelRunReveal() { this.revealPending = false }
    zoomToFit() { this.fits++ }
    setRunActive(active: boolean) { this.runActive = active }
    redraw() { this.redraws++ }
    update(scene: SsisCanvasOptions['scene'], selected: ReadonlySet<string>, lines: ReadonlySet<string>, _mode?: unknown, statuses?: Readonly<Record<string, string>>, _icon?: unknown, _tip?: unknown, heat?: unknown) { this.statuses = statuses; this.heat = heat; this.options.scene = scene; this.items = scene.nodes; this.drawn = scene.constraints; this.selected = selected; this.lines = lines }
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
afterEach(() => { while (cleanups.length) cleanups.pop()!(); engines.length = 0; layout.held = false; layout.waiting.length = 0; vi.restoreAllMocks(); vi.unstubAllGlobals() })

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

async function mountDesigner(designer: 'Control Flow' | 'Data Flow', graph = nightly, items = 2, more: { readonly snapshot?: object; readonly studio?: object; readonly openScriptDiagnostic?: () => Promise<unknown>; readonly openScript?: () => Promise<unknown>; readonly sessions?: PackageDesignerSessionStore; readonly view?: object; readonly variables?: object; readonly workbench?: object; /** Also mounts the Properties pane, beside the designer. */ readonly pane?: boolean; readonly bind?: (publish: (change: object) => void) => void } = {}) {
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
    blueprints: [], connectionsByProject: { [packageId]: connections }, testResults: {}, testingConnectionIds: [], busy: false, vault: { available: true }, ...more.snapshot
  }
  const studioListeners = new Set<() => void>()
  more.bind?.(change => { snapshot = { ...snapshot, ...change }; for (const listener of [...studioListeners]) listener() })
  const subscribe = () => () => {}, constant = (value: unknown) => ({ getSnapshot: () => value, subscribe })
  const studio: Record<string, unknown> = {
    packageLinks: packageLinks(), getSnapshot: () => snapshot, subscribe: (listener: () => void) => { studioListeners.add(listener); return () => { studioListeners.delete(listener) } },
    loadPackageGraph: async () => graph, loadDataFlow: async () => flow, registerActiveDocumentSaveHandler: () => () => {}, activeProjectId: () => undefined, registerDirtyDocument: () => ({ dispose() {} }), ...more.studio
  }
  const properties = new SsisPropertiesStore(), columnLineage = new ColumnLineageStore()
  const menus = new Map<Element, (element: Element, from: Element) => MenuTarget | null>()
  const workbench = {
    keybindings: { subscribe, getRevision: () => 0, lookup: () => undefined, lookupWorkbench: () => undefined },
    platform: 'win32', commands: { execute: vi.fn() }, notifications: { notify: vi.fn(), dismissByKey: vi.fn(), dropActions: vi.fn() }, theme: constant({ active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }),
    connections: constant([]), settings: constant({ values: {} }), gestures: { ...constant({}), onGesture: subscribe, matches: () => false }, menuTargets: { register: (element: Element, provider: (element: Element, from: Element) => MenuTarget | null) => { menus.set(element, provider) } },
    ssisPanes: { ...constant({}), location: () => 'grid' }, ssisEditorGroups: constant({ groups: [] }), panes: { location: () => 'grid' }, menus: { menuFor: constant(null) }, ssisDocuments: { ...constant({ documents: [] }), openScript: more.openScript, openScriptDiagnostic: more.openScriptDiagnostic, properties, columnLineage, packages: more.sessions, variables: { get: () => more.variables } },
    ssisStudio: new Proxy(studio, { get: (target, key) => key in target ? target[key as string] : vi.fn().mockResolvedValue(undefined) }), ...more.workbench
  } as unknown as Workbench
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; act(() => root.unmount()); host.remove() } }
  cleanups.push(unmount)
  let view: object = designer === 'Control Flow' ? more.view ?? {} : { packageGraph: graph, dataFlowTasks: [loadTask], activeTaskId: flowId, onSelectTask: vi.fn(), getAuthoritativeSidecar: () => graph.layout, onSidecarLayoutUpdated: vi.fn(), ...more.view }
  const render = () => act(() => root.render(createElement(WorkbenchProvider, {
    workbench, children: [
      designer === 'Control Flow' ? createElement(PackageDesignerTab, { key: 'designer', packageId, packageName: 'Nightly.dtsx', ...view }) : createElement(DataFlowView, { key: 'designer', ...view as Parameters<typeof DataFlowView>[0] }),
      more.pane && createElement(SsisPropertiesPane, { key: 'pane', onRequestClose: () => {} })
    ]
  })))
  render()
  await act(async () => {})
  // The package designer keeps the canvas of its event handlers beside this one.
  const engine = await vi.waitFor(async () => {
    await act(async () => {})
    return engines.findLast(item => item.items.length === items) ?? expect.fail('No canvas shows the two items.')
  })
  return {
    host, engine, properties, columnLineage, menus, unmount, notifications: workbench.notifications as unknown as Record<'notify' | 'dismissByKey' | 'dropActions', ReturnType<typeof vi.fn>>,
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
const sessionStore = (more: object = {}, links = packageLinks()) => {
  const store = new PackageDesignerSessionStore({ isLinking: (id: string) => links.isLocked(id), afterLink: (id: string, write: () => Promise<void>) => links.after(id, write), registerDirtyDocument: () => ({ dispose() {} }), markDocumentClean() {}, savePackageLayout: vi.fn(async () => ({})), ...more } as unknown as PackageDesignerStoreHost)
  cleanups.push(() => store.dispose())
  return store
}
/** The studio's own list of unsaved documents and its questions, with `answers` for what the user picks. */
const asking = (...answers: ('save' | 'discard' | 'cancel')[]) => {
  const asked: string[] = [], dirtyMap: SsisServiceHost['dirtyMap'] = new Map()
  let publish: (change: object) => void = () => {}
  let dirtyDocuments: readonly { readonly id: string }[] = []
  let shown = ''
  const show = (notice: string) => { shown = notice; publish({ notice }) }
  const notices: string[] = [], links = packageLinks(notice => { notices.push(notice); show(notice) })
  const host = {
    packageLinks: links, dirtyMap, isDisposed: () => false, getSnapshot: () => ({ dirtyDocuments }), patch: (change: object) => publish(change),
    // Open editors are asked about first, as in the studio.
    syncDirtyList: () => { const docs = [...dirtyMap.values()].map(entry => entry.doc), editor = (doc: { readonly id: string }) => doc.id.startsWith('ssis-editor:'); dirtyDocuments = [...docs.filter(editor), ...docs.filter(doc => !editor(doc))]; publish({ dirtyDocuments }) },
    api: { confirmClose: async (name: string) => { asked.push(name); return { ok: true, value: answers.shift() ?? 'cancel' } } }
  } as unknown as SsisServiceHost
  const dirty = new SsisDirtyAndPanelsController(host, () => {}, () => {})
  return {
    asked, dirty, links, notices, notice: () => shown, ids: () => dirtyDocuments.map(doc => doc.id), bind: (next: typeof publish) => { publish = next },
    studio: {
      packageLinks: links, clearNotice: () => show(''), dirtyCloseGuard: dirty.dirtyCloseGuard, registerDirtyDocument: dirty.registerDirtyDocument.bind(dirty), markDocumentClean: dirty.markDocumentClean.bind(dirty),
      confirmPackageEditorsDirty: dirty.confirmPackageEditorsDirty.bind(dirty), onDidDiscardDirtyDocument: dirty.onDidDiscardDirtyDocument.bind(dirty)
    }
  }
}
const designers = [
  { designer: 'Control Flow', toolbox: 'SSIS Toolbox', minimap: 'Toggle Minimap', kind: '[data-ssis-toolbox-kind="ScriptTask"]' },
  { designer: 'Data Flow', toolbox: 'Data Flow Toolbox', minimap: 'Toggle Data Flow Minimap', kind: '[data-ssis-df-toolbox-kind="Sort"]' }
] as const
/** Whether the middle of a line, where its label is, was brought into the fake engine's viewport. */
const showsMiddle = (engine: FakeEngine, id: string) => { const { mid } = engine.drawn.find(line => line.id === id)!, camera = engine.cameras.at(-1)!; return mid.x + camera.x > 0 && mid.x + camera.x < 320 && mid.y + camera.y > CANVAS_TOP_INSET && mid.y + camera.y < 240 }
const meets = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

describe('a row of the Problems panel', () => {
  it('shows a compiler error in Output and Problems with links to the same child script line', async () => {
    const scriptLocation = { file: 'ScriptMain.cs', line: 13, column: 7, script: {
      projectId: 'proj', packageId: 'child', targetId: 'audit', sourcePath: 'scripts/Audit'
    } }
    const openScriptDiagnostic = vi.fn().mockResolvedValue(undefined)
    const buildFailure = { timestamp: '2026-01-01T00:00:00Z', items: [{
      code: 'CS1002', severity: 'error', source: 'build', message: 'ScriptMain.cs(13,7) Semicolon expected.',
      objectName: 'Child.dtsx · Audit', scriptLocation
    }] }
    const diagnostics = { packageId, buildFailure, linterDiagnostics: [], validationDiagnostics: [], validationStatus: 'idle' }
    const { host, changeStudio, button } = await mountDesigner('Control Flow', nightly, 2, {
      openScriptDiagnostic, snapshot: {
        diagnosticsByPackage: { [packageId]: diagnostics },
        executionsByPackage: { [packageId]: {
          runId: 'old', packageId, packageName: 'Nightly', status: 'succeeded', scope: 'package', startedAtMs: 1,
          nodeStatuses: {}, pathRowCounts: {}, skippedExecutableIds: [], errorCount: 0, warningCount: 0,
          droppedCount: 2, trimmedCount: 3, logs: [{ seq: 0, timestamp: buildFailure.timestamp, level: 'info', message: 'Previous output' }]
        } }
      }
    })
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Build & Execution Output"]')!.click() })
    const output = host.querySelector('.ssis-exec-log-row')!
    expect(output.textContent).toContain('CS1002 ScriptMain.cs(13,7) Semicolon expected.')
    expect(host.textContent).not.toMatch(/Previous output|messages left out|queue throttled/)
    await act(async () => { output.querySelector<HTMLButtonElement>('button.link-button')!.click() })
    expect(button('Clear Execution Output').disabled).toBe(false)
    changeStudio({ diagnosticsByPackage: { [packageId]: { ...diagnostics, buildFailure: { ...buildFailure, outputCleared: true } } } })
    expect(button('Clear Execution Output').disabled).toBe(true)
    expect(host.querySelector('.ssis-exec-log-row')).toBeNull()
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Problems"]')!.click() })
    const row = host.querySelector<HTMLButtonElement>('[aria-label="Package diagnostics"] button')!
    expect(row.textContent).toContain('CS1002')
    expect(row.textContent).toContain('ScriptMain.cs(13,7)')
    await act(async () => { row.click() })
    expect(openScriptDiagnostic.mock.calls.map(([location]) => location)).toEqual([scriptLocation, scriptLocation])
  })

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
  it('keeps the visible designer’s own target and portability badge when another solution takes focus (UI-770)', async () => {
    const owner = {
      kind: 'standalone', solutionId: 'A', name: 'Nightly.dtsx', standalonePackage: { id: packageId },
      trusted: true, projects: [], hostState: { supported: true }
    }
    const other = { ...owner, solutionId: 'B', name: 'Other.dtsx', standalonePackage: { id: 'other' } }
    const dotnet = { solutionId: 'A', selectedTargetId: 'local-dotnet', resolvedTargetId: 'local-dotnet' }
    const windows = { solutionId: 'B', selectedTargetId: 'local-windows', resolvedTargetId: 'local-windows' }
    const targets = [
      { targetId: dotnet.selectedTargetId, available: true, kind: 'localCrossPlatform', label: 'Local .NET', shortLabel: '.NET' },
      { targetId: windows.selectedTargetId, available: true, kind: 'localWindows', label: 'Local Windows', shortLabel: 'Windows' }
    ]
    const active = (workspace: typeof owner, selection: typeof dotnet) => ({
      workspace, activeSolutionId: workspace.solutionId,
      executionTargets: { selectedTargetId: selection.selectedTargetId, resolvedTargetId: selection.resolvedTargetId, targets, solutionTargets: [dotnet, windows] }
    })
    const report = { ...dotnet, nodeTiers: {}, findings: [], overallTier: 'translatedCrossPlatform', summary: { translatedCount: 1 } }
    let publish!: (change: object) => void
    const { host } = await mountDesigner('Control Flow', nightly, 2, {
      bind: next => { publish = next }, studio: { analyzePortability: vi.fn() },
      snapshot: { ...active(owner, dotnet), workspaces: [owner, other], portabilityByPackage: { [packageId]: { report } } }
    })
    const target = () => host.querySelector('[data-testid="ssis-target-selector-btn"]')?.getAttribute('aria-label')
    expect(target()).toBe('Execution Target: Local .NET')
    act(() => publish(active(other, windows)))
    expect(target()).toBe('Execution Target: Local .NET')
    expect(host.querySelector('[aria-label="Portability: 1 Translated"]')).not.toBeNull()
  })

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

  it('says its Data Viewers are closed when their panel is opened again during it, until the next run', async () => {
    const waiting = 'Waiting for rows on path "Rows"', closed = 'Closed for this run. Run the package again to see rows on path "Rows".'
    let deliver: (event: unknown) => void = () => {}
    const real = new SsisStudioService({ platform: 'win32', ssisStudio: { onWorkspaceChanged: () => () => {}, onRecentChanged: () => () => {}, onExecutionEvent: (listener: typeof deliver) => { deliver = listener; return () => {} } } } as never)
    cleanups.push(() => real.dispose())
    const started = (runId: string) => act(async () => { deliver({ type: 'started', runId, packageId, packageName: 'Nightly', scope: 'package', targetBand: '16.0', ssisHostPid: 1, skippedExecutableIds: [] }); real.flushPendingExecutionEvents() })
    const meta = (runId: string) => act(async () => { deliver({ ...viewer, type: 'viewerMeta', runId, packageId, columns: [{ name: 'Id', lineageId: '1', dataType: 'DT_I4' }] }); real.flushPendingExecutionEvents() })
    const { host } = await mountDesigner('Control Flow', nightly, 2, {
      studio: {
        getSnapshot: () => real.getSnapshot(), subscribe: (listener: () => void) => real.subscribe(listener), detachActiveDataViewers: (id: string) => real.detachActiveDataViewers(id),
        scrubDataViewers: (id: string) => real.scrubDataViewers(id), dataViewersClosed: (id: string) => real.dataViewersClosed(id)
      }
    })
    const toggle = () => act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Toggle Live Data Viewers"]')!.click() })
    const panel = () => host.querySelector('.ssis-dv-panel')
    const chip = () => panel()!.querySelector('[data-testid="ssis-dv-status"]')!.getAttribute('title')
    const off = (name: string) => [...panel()!.querySelectorAll('button')].find(button => (button.getAttribute('aria-label') ?? button.textContent) === name)!.disabled
    act(() => { real.toggleAttachedDataViewer(packageId, { viewerId: 'dv', taskId: flowId, pathId: 'p', pathName: 'Rows' }) })
    await started('run-1')
    await toggle()
    expect(panel()!.textContent).toContain(waiting)
    await toggle()
    expect(panel()).toBeNull()
    // Rows that come after that do not open it again.
    await meta('run-1')
    expect(panel()).toBeNull()
    await toggle()
    expect(panel()!.textContent).toContain(closed)
    expect(panel()!.textContent).not.toContain('Waiting')
    // A pause would hold the run with nothing here to show or end it.
    expect([chip(), off('Pause'), off('Next Buffer'), off('Detach')]).toEqual(['Closed', true, true, false])
    await started('run-2')
    expect(panel()!.textContent).toContain(waiting)
    expect([chip(), off('Pause')]).toEqual(['Ready', false])
    await meta('run-2')
    const controls = panel()!.querySelector('[aria-label="Live Data Viewer controls"]')!
    expect(controls.querySelector('[role="tab"][aria-selected="true"] .ssis-sub-tab-count')?.textContent).toBe('0')
    expect(controls.querySelector('.ssis-dv-metrics')?.textContent).toBe('1 col')
    expect(controls.textContent).not.toMatch(/shown|seen/)
  })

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

  it('starts to show a run only once its questions are answered, then nothing of the run before it', async () => {
    let answer!: (saved: boolean) => void, reply!: (value: object) => void
    const failed = execution('failed', { finishedAtMs: 5, elapsedMs: 4, errorCount: 2, nodeStatuses: { a: 'failed' } })
    const startLocalExecution = vi.fn((_input: object, _name: string, _requestedAtMs: number) => new Promise<object>(resolve => { reply = resolve }))
    const { engine, host, press, changeStudio } = await mountDesigner('Control Flow', nightly, 2, {
      snapshot: { ...failed, dirtyDocuments: [{ id: `ssis-editor:${packageId}:task:a`, name: 'Child' }] }, studio: { confirmPackageEditorsDirty: () => new Promise<boolean>(resolve => { answer = resolve }), startLocalExecution }
    })
    const status = () => host.querySelector('.ssis-run-status-chip')!.textContent
    const statuses = () => engine.statuses?.a ?? 'none'
    expect([status(), statuses()]).toEqual([expect.stringContaining('Failed'), 'failed'])
    await press('Run Package')
    expect([status(), statuses()]).toEqual([expect.stringContaining('Failed'), 'failed'])
    expect(startLocalExecution).not.toHaveBeenCalled()
    const answeredAtMs = Date.now()
    await act(async () => { answer(true) })
    await vi.waitFor(() => expect(startLocalExecution).toHaveBeenCalledTimes(1))
    expect(startLocalExecution.mock.calls[0]![2]).toBeGreaterThanOrEqual(answeredAtMs)
    expect([status(), statuses()]).toEqual([expect.stringContaining('Starting'), 'none'])
    // It ends before the reply is here.
    changeStudio(execution('succeeded', { runId: 'run-2', finishedAtMs: 9, elapsedMs: 3 }))
    expect(status()).toContain('Succeeded')
    await act(async () => { reply({ supported: true, runId: 'run-2' }) })
    expect(status()).toContain('Succeeded')
    // A start that is canceled in its questions leaves the last run as it was.
    await press('Run Package')
    await act(async () => { answer(false) })
    expect(status()).toContain('Succeeded')
    expect(startLocalExecution).toHaveBeenCalledTimes(1)
  })

  it('takes the Timeline and the heat map of the last run away while a new one starts, but not an imported one', async () => {
    let refuse!: () => void
    for (const [source, stays] of [['local', false], ['ssisdb', true]] as const) {
      const perf = { packageId, packageName: 'Nightly', source, executionId: 77, status: 'succeeded', totalDurationMs: 4_020, criticalPathMs: 5, criticalPathNodeIds: [], peakParallelism: 1, matchedNodeCount: 0, nodeMetrics: [], spans: [], warnings: [], heatMapByNodeId: {} }
      const shown = { perfByPackage: { [packageId]: perf }, heatMapEnabledByPackage: { [packageId]: true } }
      const { engine, host, press, unmount } = await mountDesigner('Control Flow', nightly, 2, {
        snapshot: { ...execution('succeeded', { elapsedMs: 4_020 }), ...shown }, studio: { startLocalExecution: () => new Promise(resolve => { refuse = () => resolve({ supported: false, reason: 'No runner' }) }) }
      })
      await act(async () => { host.querySelector<HTMLButtonElement>('.ssis-studio-run-bar button[aria-label="Timeline"], .ssis-studio-run-bar button[title*="Timeline"]')!.click() })
      const dock = () => host.querySelector('.ssis-exec-output-dock')!.textContent
      expect(dock()).toContain('4.02s')
      expect(engine.heat).toBe(perf.heatMapByNodeId)
      await press('Run Package')
      await vi.waitFor(() => expect(host.querySelector('.ssis-run-status-chip')!.textContent).toContain('Starting'))
      expect(dock()!.includes('4.02s')).toBe(stays)
      expect(dock()!.includes('Starting the package…')).toBe(!stays)
      expect(dock()).not.toContain('No timeline yet')
      expect(engine.heat).toBe(stays ? perf.heatMapByNodeId : undefined)
      await act(async () => refuse())
      expect(dock()).toContain('4.02s')
      expect(engine.heat).toBe(perf.heatMapByNodeId)
      unmount()
      for (const startingNewRun of [false, true]) {
        const dataFlow = await mountDesigner('Data Flow', nightly, 2, { snapshot: shown, view: { startingNewRun } })
        expect(dataFlow.engine.heat).toBe(stays || !startingNewRun ? perf.heatMapByNodeId : undefined)
        dataFlow.unmount()
      }
    }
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

describe('a container of the Control Flow', () => {
  const link = (id: string, from: string, to: string) => ({ id, refId: `Package.PrecedenceConstraints[${id}]`, objectName: id, fromRefId: `Package\\${from}`, toRefId: `Package\\${to}`, value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false })
  const box = { ...task('box', 'Box', 'Sequence'), isContainer: true }
  const graph = {
    ...nightly, executables: [...nightly.executables, box], precedenceConstraints: [link('One', 'Child', 'Prepare'), link('Two', 'Prepare', 'Box')],
    layout: { ...nightly.layout, controlFlow: { nodes: { ...nightly.layout.controlFlow.nodes, 'Package\\Box': { x: 400, y: 80, width: 340, height: 220 } }, annotations: [] } }
  } as unknown as SsisPackageGraphDto
  const into = (id: string | null) => ({ reparent: true, targetContainerId: id }) as const
  const notice = (count: string) => expect.objectContaining({ message: expect.stringContaining(count), actions: [expect.objectContaining({ label: 'Undo' })] })

  it('says that a constraint is removed with the task that is dragged into it, and undoes that', async () => {
    const { engine, notifications } = await mountDesigner('Control Flow', graph, 3)
    const count = () => engine.options.scene.constraints.length
    const parentOf = (id: string) => (engine.items.find(item => item.id === id) as unknown as { parentId: string | null }).parentId
    expect(count()).toBe(2)
    const drag = (id: string, target: string | null, dx: number) => act(async () => { engine.options.onCommitDrag(dx, 0, into(target), new Set([id])) })
    await drag('b', 'box', 400)
    expect(parentOf('b')).toBe('box')
    expect(notifications.notify).toHaveBeenCalledTimes(1)
    expect(notifications.notify).toHaveBeenLastCalledWith(notice('2 precedence constraints removed.'))
    expect(notifications.dropActions).not.toHaveBeenCalledWith(expect.stringMatching(/^ssis:constraints:/))
    const undo = notifications.notify.mock.lastCall![0].actions[0].run as () => void
    await act(async () => { undo() })
    expect(parentOf('b')).toBeNull()
    expect(notifications.dismissByKey).toHaveBeenCalledWith(notifications.notify.mock.lastCall![0].key, { silent: true })

    await drag('a', 'box', 400)
    expect(notifications.notify).toHaveBeenLastCalledWith(notice('1 precedence constraint removed.'))
    const { key, actions } = notifications.notify.mock.lastCall![0]
    // Another change follows, so its Undo would take that one back. Moving the task out of the container removes no other constraint.
    await drag('a', null, -400)
    expect(notifications.notify).toHaveBeenCalledTimes(2)
    expect(notifications.dropActions).toHaveBeenCalledWith(key)
    await act(async () => { actions[0].run() })
    expect(parentOf('a')).toBeNull()
    // The message is wrong once the removal itself is undone.
    const canvas = getSsisCanvasController(packageId)!
    expect(notifications.dismissByKey).toHaveBeenCalledTimes(1)
    await act(async () => { canvas.undo() })
    expect(notifications.dismissByKey).toHaveBeenCalledTimes(1)
    await act(async () => { canvas.undo() })
    expect(count()).toBe(2)
    expect(notifications.dismissByKey).toHaveBeenCalledTimes(2)
    expect(notifications.dismissByKey).toHaveBeenLastCalledWith(key, { silent: true })
  })

  it.each(['Control Flow', 'Data Flow'] as const)('keeps Edit and Edit Script secondary on the %s selection bar', async designer => {
    const script = task('script', 'Print', 'ScriptTask')
    const { host, engine } = await mountDesigner(designer, { ...nightly, executables: [nightly.executables[0]!, script] }, 2, {
      studio: { loadDataFlow: async () => ({ ...flow, components: [flow.components[0]!, component('script', 'ScriptComponent')] }) }
    })
    for (const [id, label] of [['a', 'Edit…'], ['script', 'Edit Script…']] as const) {
      act(() => {
        if (designer === 'Control Flow') engine.options.onSelectNodes(new Set([id]))
        else engine.options.dataFlow!.onSelectComponents(new Set([id]))
      })
      const edit = [...host.querySelectorAll<HTMLButtonElement>('.ssis-selection-hud button')].find(button => button.textContent === label)!
      expect([edit.dataset.controlVariant, edit.classList.contains('primary')]).toEqual(['secondary', false])
    }
  })

  it('names what a constraint with only an expression waits for in the selection bar', async () => {
    const byExpression = { ...graph, precedenceConstraints: [{ ...graph.precedenceConstraints[0]!, evalOp: 'Expression', expression: '@[User::Go]' }, graph.precedenceConstraints[1]!] } as SsisPackageGraphDto
    const { host, engine } = await mountDesigner('Control Flow', byExpression, 3)
    const pill = async (id: string) => { await act(async () => { engine.options.onSelectConstraint(id) }); return host.querySelector('.ssis-canvas-hud-top .ssis-pill')?.textContent }
    expect([await pill('One'), await pill('Two')]).toEqual(['Expression', 'Success'])
    const edit = [...host.querySelectorAll<HTMLButtonElement>('.ssis-selection-hud button')].find(button => button.textContent === 'Edit…')!
    expect([edit.dataset.controlVariant, edit.classList.contains('primary')]).toEqual(['secondary', false])
  })

  it.each([
    ['an Execute SQL Task', 'b', 'Parameter Mapping', 'Add Parameter', 'Parameter Variable Name'],
    ['a Foreach Loop', 'each', 'Variable Mappings', 'Add Mapping', 'Mapped Variable']
  ])('offers the variables of the package in %s, unsaved ones included', async (_name, id, tab, add, label) => {
    const each = { ...task('each', 'Each', 'ForEachLoop'), creationName: 'STOCK:FOREACHLOOP', isContainer: true }
    const variable = (name: string) => ({ namespace: 'User', name, dataType: 8, dataTypeName: 'String', readOnly: false })
    const getPackageVariables = vi.fn(async () => ({ variables: [variable('Saved')], systemVariables: [], packageParameters: [], projectParameters: [] }))
    const { engine, press } = await mountDesigner('Control Flow', { ...nightly, executables: [...nightly.executables, each] }, 3, { studio: { getPackageVariables }, variables: { dirty: true, rows: [variable('Saved'), variable('Unsaved')] } })
    await act(async () => { engine.options.onDoubleClickNode(id) })
    await vi.waitFor(() => expect(document.querySelector('.ssis-editor-modal [role="tab"]')).toBeTruthy())
    await press(tab)
    await press(add)
    const field = document.querySelector<HTMLInputElement>(`.ssis-editor-modal input[aria-label="${label}"]`)!
    await vi.waitFor(() => expect([...document.getElementById(field.getAttribute('list')!)!.querySelectorAll('option')].map(option => option.value)).toEqual(['User::Saved', 'User::Unsaved']))
  })

  it.each(['application/x-varia-ssis-kind', 'application/x-varia-ssis-ext-task', 'application/x-varia-ssis-shared-script', 'application/x-varia-ssis-blueprint'])('is marked while something of the kind %s is dragged over it', async mime => {
    const { host, engine } = await mountDesigner('Control Flow', graph, 3)
    const shell = host.querySelector('[data-ssis-canvas]')!, inside = engine.items.find(item => item.id === 'box')!
    const drag = (type: string, x: number, y: number) => act(async () => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
      Object.defineProperty(event, 'dataTransfer', { value: { types: [mime], dropEffect: 'none', getData: (wanted: string) => wanted === mime && mime.endsWith('-kind') ? 'ScriptTask' : '' } })
      shell.dispatchEvent(event)
    })
    const x = inside.x + inside.width / 2, y = inside.y + inside.height - 20
    await drag('dragover', x, y)
    expect(engine.dropContainer).toBe('box')
    await drag('dragover', 5, 5)
    expect(engine.dropContainer).toBeNull()
    await drag('dragover', x, y)
    await drag('dragleave', x, y)
    expect(engine.dropContainer).toBeNull()
    await drag('dragover', x, y)
    await drag('drop', x, y)
    expect(engine.dropContainer).toBeNull()
    if (!mime.endsWith('-kind')) return
    expect(engine.items).toHaveLength(4)
    expect((engine.items.find(item => !['a', 'b', 'box'].includes(item.id)) as unknown as { parentId: string }).parentId).toBe('box')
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

  it('refuses a name in an editor that another item has', async () => {
    const { engine, press } = await mountDesigner(designer)
    const taken = designer === 'Control Flow' ? 'Prepare' : 'b'
    await act(async () => { if (engine.options.dataFlow) engine.options.dataFlow.onDoubleClickComponent('a'); else engine.options.onDoubleClickNode('a') })
    const field = await vi.waitFor(() => document.querySelector<HTMLInputElement>('.ssis-editor-modal input[aria-label="Name"]') ?? expect.fail('No editor.'))
    const type = (value: string) => act(async () => {
      field.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await type(taken)
    expect(document.querySelector('.ssis-editor-modal [role="alert"]')?.textContent).toContain(`An item named "${taken}" already exists in this scope.`)
    await type('Free')
    expect(document.querySelector('.ssis-editor-modal [role="alert"]')).toBeNull()
    await act(async () => { field.blur() })
    await press('Apply Changes')
    expect(document.querySelector('.ssis-editor-modal')).toBeNull()
    const renamed = engine.items.find(item => item.id === 'a') as unknown as { executable?: { objectName: string }; component?: { name: string } }
    expect(renamed.executable?.objectName ?? renamed.component?.name).toBe('Free')
  })

  describe('a shared script chosen in an editor', () => {
    const controlFlow = designer === 'Control Flow', kind = controlFlow ? 'scriptTask' : 'scriptComponent'
    const shared = ['Audit', 'Clean'].map(name => ({ name, kind, sourcePath: `shared-scripts/${name}`, tier: 'tierA', usageSummary: 'Not used', usages: [] }))
    const project = '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="ST_linked" VSTAMajorVersion="17" VSTAMinorVersion="0" Language="CSharp" EntryPoint="Run" /></DTS:ObjectData>'
    /** A task or component without a script project, which only linking gives it. */
    async function openEditor(linkFails = false, answer: Promise<unknown> = Promise.resolve(), linkedBefore = '', { guard, linking, saving, afterRead, sessions, dtsId = 'a', secondDtsId, line, variables, reading, pane, child, linkedColumns = 0 }: { /** How many columns the component has once it is linked. */ readonly linkedColumns?: number; /** Holds each read of the file. */ readonly reading?: () => Promise<void> | undefined; readonly pane?: boolean; /** The window the editor opens in. */ readonly child?: Window; readonly line?: SsisPrecedenceConstraintDto; readonly variables?: string; readonly secondDtsId?: string; readonly guard?: ReturnType<typeof asking>; readonly linking?: Promise<void>; readonly afterRead?: () => Promise<void>; readonly sessions?: PackageDesignerSessionStore; readonly saving?: Promise<void>; readonly dtsId?: string } = {}) {
      const disk = { linked: linkedBefore, name: controlFlow ? 'Child' : 'a', dtsId, described: {}, others: [] as readonly string[], second: controlFlow ? 'Prepare' : 'b', secondDtsId, lines: line ? [line] : [] }
      // The version in the file last, after those that only Varia has written over since another program's change.
      let versions = ['1'.padStart(64, '0')], count = 1
      const next = () => (++count).toString(16).padStart(64, '0'), write = () => { versions = [...versions, next()] }, version = () => ({ fileSha256: versions.at(-1)! })
      const changeOutside = () => { versions = [next()]; disk.others = ['z'] }
      const packageChangedOutside = async (_id: string, held: string | undefined) => !held || !versions.includes(held)
      /** For each save that names a version, whether it names one that the backend lets it write over without asking. */
      const saves: boolean[] = [], sentIds: (readonly (string | undefined)[])[] = []
      const save = (base: string | undefined, { description }: { readonly description?: string }) => { if (base) saves.push(versions.includes(base)); disk.described = description ? { description } : {}; write() }
      // The id of a task stays. That of a component is the RefId it was saved with.
      const refId = () => controlFlow ? `Package\\${disk.name}` : `${flowRef}\\${disk.name}`, savedId = () => controlFlow || disk.name === 'a' ? 'a' : refId()
      // The link leaves the variables an item had without a script project.
      const projectXml = () => (disk.linked ? project : project.replace(' Name="ST_linked"', '').replace('"Run"', '"Main"')).replace(' />', variables ? ` ReadOnlyVariables="${variables}" />` : ' />')
      const scriptTask = () => ({ ...task(disk.dtsId || refId(), disk.name, 'ScriptTask'), dtsId: disk.dtsId, ...(disk.linked || variables ? { objectDataXml: projectXml() } : {}) })
      const scriptComponent = () => ({ ...component('a', 'ScriptComponent'), id: savedId(), refId: refId(), name: disk.name, columns: Array.from({ length: disk.linked ? linkedColumns : 0 }, (_, index) => ({ lineageId: `c${index}`, name: `A column with a long name ${index}`, formattedType: 'i4', componentId: savedId(), componentName: disk.name, originComponentId: savedId(), originComponentName: disk.name, isErrorColumn: false, isRenamed: false, hasBrokenLineage: false })), properties: [
        ...(disk.linked || variables ? [{ name: 'VSTAProjectName', value: disk.linked ? 'SC_linked' : '', dataType: 'System.String' }] : []),
        ...(variables ? [{ name: 'ReadOnlyVariables', value: variables, dataType: 'System.String' }] : [])
      ] })
      const second = () => {
        if (!controlFlow) return { ...flow.components[1]!, ...disk.described, id: disk.second === 'b' ? 'b' : `${flowRef}\\${disk.second}`, refId: `${flowRef}\\${disk.second}`, name: disk.second }
        const given = disk.secondDtsId === undefined ? {} : { id: disk.secondDtsId || `Package\\${disk.second}`, dtsId: disk.secondDtsId }
        return { ...nightly.executables[1]!, ...disk.described, objectName: disk.second, refId: `Package\\${disk.second}`, ...given }
      }
      const linkSharedScript = vi.fn(async ({ sharedSourcePath }: { sharedSourcePath: string }) => {
        await linking
        if (linkFails) throw new Error('The shared script is gone.')
        disk.linked = sharedSourcePath
        write()
        return { targetId: 'a', vstaProjectName: controlFlow ? 'ST_linked' : 'SC_linked', sourcePath: sharedSourcePath, tier: 'tierA', isLinked: true }
      })
      const ensureScriptExternalized = vi.fn(async () => ({ sourcePath: disk.linked, created: false, extracted: false, strippedSourceBinary: false }))
      const openScript = vi.fn(async () => {})
      const unsaved = new Set<string>()
      const registerDirtyDocument = ({ id }: { id: string }) => { unsaved.add(id); return { dispose: () => { unsaved.delete(id) } } }
      vi.stubGlobal('varia', { ssisStudio: { inspectScriptTarget: async ({ targetId }: { targetId: string }) => ![savedId(), refId(), disk.dtsId].includes(targetId) ? { ok: false, error: 'No such script.' } : (await answer, { ok: true, value: {
        kind, targetId: 'a', displayName: 'a', vstaProjectName: '', language: 'CSharp', entryPoint: 'Main', sourcePath: disk.linked, externalized: !!disk.linked, hasBinary: false, isLinked: !!disk.linked, tier: 'tierA',
        readOnlyVariables: [], readWriteVariables: [], packages: [], sharedLibraries: [], initialized: true
      } }) } })
      const graph = () => controlFlow ? { ...nightly, executables: [scriptTask(), second(), ...disk.others.map(name => task(name, name, 'SendMail'))], precedenceConstraints: disk.lines, ...version() } : nightly
      if (child) vi.spyOn(window, 'open').mockReturnValue(child)
      const inWindow = child && { dialogWindows: true, attachWindow: (target: Window) => windows.add(target) }
      const designerView = await mountDesigner(designer, graph() as SsisPackageGraphDto, 2, { openScript, pane: pane ?? false, ...(inWindow ? { workbench: inWindow } : {}), snapshot: { sharedScripts: shared }, ...(sessions ? { sessions } : {}), ...(guard ? { bind: guard.bind } : {}), studio: {
        loadPackageGraph: async () => { await reading?.(); const read = graph(); if (disk.linked) await afterRead?.(); return read },
        loadDataFlow: async ({ taskId }: { taskId: string }) => { await reading?.(); const read = { ...flow, taskId, ...version(), components: taskId === flowId ? [scriptComponent(), second(), ...disk.others.map(name => component(name, 'Sort'))] : [flow.components[1]!] }; if (disk.linked) await afterRead?.(); return read },
        linkSharedScript, ensureScriptExternalized, registerDirtyDocument, packageChangedOutside,
        savePackageGraph: async ({ executables, precedenceConstraints, baseSha256 }: { executables: readonly { readonly objectName: string; readonly description?: string; readonly dtsId?: string }[]; precedenceConstraints: readonly SsisPrecedenceConstraintDto[]; baseSha256?: string }) => { sentIds.push(executables.map(item => item.dtsId)); await saving; disk.lines = precedenceConstraints.map(item => ({ ...item, id: '{line}', dtsId: '{line}', refId: item.refId || `Package.PrecedenceConstraints[${item.objectName}]` })); disk.name = executables[0]!.objectName; disk.dtsId ||= '{given}'; disk.second = executables[1]!.objectName; if (disk.secondDtsId === '') disk.secondDtsId = '{second}'; save(baseSha256, executables[1]!); return { ...graph(), ...version() } },
        saveDataFlow: async ({ components, baseSha256 }: { components: readonly { readonly name: string; readonly description?: string }[]; baseSha256?: string }) => { await saving; disk.name = components[0]!.name; disk.second = components[1]!.name; save(baseSha256, components[1]!); return { dataFlow: { ...flow, ...version(), components: [scriptComponent(), second()] } } },
        ...guard?.studio
      } })
      const { engine } = designerView
      const editor = () => (child?.document ?? document).querySelector<HTMLElement>('.ssis-editor-modal')
      const open = async () => {
        await act(async () => { if (engine.options.dataFlow) engine.options.dataFlow.onDoubleClickComponent(engine.items[0]!.id); else engine.options.onDoubleClickNode(engine.items[0]!.id) })
        await vi.waitFor(() => expect(editor()?.querySelector('[role="tab"]')).toBeTruthy())
        await act(async () => {})
      }
      await open()
      const rename = (name: string) => act(async () => {
        const field = editor()!.querySelector<HTMLInputElement>(`input[aria-label="Script ${controlFlow ? 'Task' : 'Component'} Name"]`)!
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, name)
        field.dispatchEvent(new Event('input', { bubbles: true }))
        field.blur()
      })
      const source = () => controlFlow ? [...editor()!.querySelectorAll<HTMLElement>('[role="radio"]')].find(card => card.getAttribute('aria-checked') === 'true')?.textContent : editor()!.querySelector<HTMLSelectElement>('select[aria-label="Script Source"]')!.value
      const choose = async (sourcePath: string) => {
        if (controlFlow) await act(async () => { [...editor()!.querySelectorAll<HTMLElement>('[role="radio"]')].find(card => card.textContent?.includes('Link Shared Script'))!.click() })
        const list = editor()!.querySelector<HTMLSelectElement>(`select[aria-label="${controlFlow ? 'Shared Script to Link' : 'Script Source'}"]`)!
        await act(async () => { list.value = sourcePath; list.dispatchEvent(new Event('change', { bubbles: true })) })
      }
      const footer = (name: string) => act(async () => { [...editor()!.querySelectorAll<HTMLElement>('.ssis-ed-footer button')].find(button => button.textContent === name)!.click() })
      const applied = () => {
        const item = engine.items[0] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }
        return item.executable?.objectDataXml ?? item.component?.properties?.find(property => property.name === 'VSTAProjectName')?.value
      }
      return { ...designerView, editor, open, rename, source, choose, footer, applied, linkSharedScript, openScript, ensureScriptExternalized, unsaved, changeOutside, saves, sentIds }
    }

    it('is linked by Apply, and what the link wrote stays', async () => {
      const { editor, choose, footer, applied, linkSharedScript, unsaved } = await openEditor()
      expect(editor()!.textContent).not.toContain('Unsaved')
      await choose('shared-scripts/Clean')
      expect(editor()!.textContent).toContain('Not linked yet.')
      expect(editor()!.textContent).toContain('Unsaved')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(linkSharedScript).toHaveBeenCalledWith(expect.objectContaining({ sharedSourcePath: 'shared-scripts/Clean' }))
      expect(applied()).toContain(controlFlow ? 'Name="ST_linked"' : 'SC_linked')
      if (controlFlow) expect(applied()).toContain('EntryPoint="Run"')
      // The link is in the saved package, so nothing is left to save.
      expect([...unsaved]).toEqual([])
    })

    it.each([['nothing else', false], ['a description', true]])('keeps the variables of an item without a script project when it is applied with %s', async (_name, described) => {
      const { engine, editor, choose, footer, applied } = await openEditor(false, undefined, '', { variables: 'User::Rows' })
      await choose('shared-scripts/Clean')
      if (described) await act(async () => {
        const field = editor()!.querySelector<HTMLInputElement>(`input[aria-label="Script ${controlFlow ? 'Task' : 'Component'} Description"]`)!
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Typed')
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(applied()).toContain(controlFlow ? 'Name="ST_linked"' : 'SC_linked')
      const { executable, component: comp } = engine.items[0] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }
      expect((executable ?? comp)!.description || '').toBe(described ? 'Typed' : '')
      if (executable) expect(executable.objectDataXml).toContain('ReadOnlyVariables="User::Rows"')
      else expect(comp!.properties!.find(property => property.name === 'ReadOnlyVariables')?.value).toBe('User::Rows')
    })

    it('shows the linked one that is not among the shared scripts any more, and can be another one', async () => {
      const { editor, choose, footer, linkSharedScript } = await openEditor(false, undefined, 'shared-scripts/Gone')
      const list = () => editor()!.querySelector<HTMLSelectElement>(`select[aria-label="${controlFlow ? 'Shared Script to Link' : 'Script Source'}"]`)!
      await vi.waitFor(() => expect(list().value).toBe('shared-scripts/Gone'))
      expect(list().selectedOptions[0]!.textContent).toContain('shared-scripts/Gone')
      expect(editor()!.textContent).not.toContain('Not linked yet.')
      await choose('shared-scripts/Audit')
      expect(editor()!.textContent).toContain('Not linked yet.')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledWith(expect.objectContaining({ sharedSourcePath: 'shared-scripts/Audit' }))
    })

    it('is linked before its code opens', async () => {
      const { editor, choose, footer, linkSharedScript, openScript, ensureScriptExternalized } = await openEditor()
      await choose('shared-scripts/Clean')
      await footer('Apply & Edit Script…')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(openScript).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: 'shared-scripts/Clean' }))
      // A shared script has its own tier and references.
      const [asked] = ensureScriptExternalized.mock.lastCall as unknown as [Record<string, unknown>]
      expect(asked.targetId).toBeTruthy()
      for (const own of ['tier', 'initialPackages', 'initialSharedLibraries']) expect(asked[own], own).toBeUndefined()
    })

    it('is still the current one after it was linked and renamed by one Apply, before the name is saved', async () => {
      const { editor, open, rename, source, choose, footer, linkSharedScript, unsaved } = await openEditor()
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(unsaved.size).toBe(1)
      await open()
      await vi.waitFor(() => expect(source()).toContain(controlFlow ? 'Link Shared Script' : 'shared-scripts/Clean'))
      expect(editor()!.textContent).not.toContain('Not linked yet.')
    })

    it('leaves the name check on once linking has saved an earlier name', async () => {
      const { editor, open, rename, choose, footer, press } = await openEditor()
      await rename('Renamed')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      await open()
      await choose('shared-scripts/Clean')
      await press(controlFlow ? 'Link Shared Script' : 'Link')
      await vi.waitFor(() => expect(editor()!.textContent).toContain('Linked to shared-scripts/Clean.'))
      await vi.waitFor(() => expect(editor()!.textContent).not.toContain('Not linked yet.'))
      const taken = controlFlow ? 'Prepare' : 'b'
      await rename(taken)
      expect(editor()!.querySelector('[role="alert"]')?.textContent).toContain(`An item named "${taken}" already exists in this scope.`)
      await rename('Renamed')
      expect(editor()!.querySelector('[role="alert"]')).toBeNull()
    })

    it.each(['Apply', 'Link'])('is not reported under a name that is being replaced, by %s', async how => {
      const { editor, rename, choose, footer, press, notifications } = await openEditor()
      const told = () => notifications.notify!.mock.calls.map(([notice]) => notice.message as string).filter(message => message.startsWith('Linked'))
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      if (how === 'Apply') await footer('Apply')
      else await press(controlFlow ? 'Link Shared Script' : 'Link')
      await vi.waitFor(() => expect(told()).toEqual([`Linked the Script ${controlFlow ? 'Task' : 'Component'} to shared script shared-scripts/Clean.`]))
      if (how === 'Apply') await vi.waitFor(() => expect(editor()).toBeNull())
    })

    it.each([['the saved script is its own', ''], ['another one is linked', 'shared-scripts/Audit']])('stays chosen when the answer that %s comes after the choice', async (_case, linkedBefore) => {
      let answer!: () => void
      const { editor, source, choose } = await openEditor(false, new Promise<void>(resolve => { answer = resolve }), linkedBefore)
      await choose('shared-scripts/Clean')
      await act(async () => { answer(); await Promise.resolve() })
      await act(async () => {})
      expect(source()).toContain(controlFlow ? 'Link Shared Script' : 'shared-scripts/Clean')
      expect(editor()!.querySelector<HTMLSelectElement>(`select[aria-label="${controlFlow ? 'Shared Script to Link' : 'Script Source'}"]`)!.value).toBe('shared-scripts/Clean')
      expect(editor()!.textContent).toContain('Not linked yet.')
    })

    it('keeps the editor open when it cannot be linked', async () => {
      const { editor, choose, footer, applied } = await openEditor(true)
      await choose('shared-scripts/Audit')
      await footer('Apply')
      expect(editor()!.textContent).toContain('The shared script is gone.')
      expect(applied()).toBeUndefined()
    })

    it('is linked by a save that takes the editor along, which leaves nothing unsaved', async () => {
      const guard = asking('save'), { editor, choose, applied, linkSharedScript } = await openEditor(false, undefined, '', { guard })
      await choose('shared-scripts/Audit')
      await choose('shared-scripts/Clean')
      expect(guard.ids()).toHaveLength(1)
      await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(true) })
      expect(guard.asked).toHaveLength(1)
      expect(editor()).toBeNull()
      expect(linkSharedScript.mock.calls.map(([input]) => input.sharedSourcePath)).toEqual(['shared-scripts/Clean'])
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      expect(guard.ids()).toEqual([])
    })

    it('stops what waits for the save when it cannot be linked', async () => {
      const guard = asking('save'), { editor, rename, choose, applied } = await openEditor(true, undefined, '', { guard })
      await choose('shared-scripts/Audit')
      await rename('Renamed')
      await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(false) })
      expect(editor()!.textContent).toContain('The shared script is gone.')
      expect(applied()).toBeUndefined()
      expect(guard.ids()).toHaveLength(1)
    })

    it.each(['Apply', 'Link', 'Apply & Edit Script…'])('lets a save and a close wait while %s links it, and then go on', async how => {
      let link!: () => void
      const guard = asking('save'), { engine, editor, rename, choose, footer, press, applied, linkSharedScript, openScript } = await openEditor(false, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }) })
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      const [id] = guard.ids()
      if (how === 'Link') await press(controlFlow ? 'Link Shared Script' : 'Link')
      else await footer(how)
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      const ended = vi.fn()
      let save!: Promise<boolean>, close!: Promise<boolean>
      await act(async () => {
        save = guard.dirty.dirtyCloseGuard.saveDocument(id!)
        close = guard.dirty.confirmPackageEditorsDirty(packageId)
        void save.then(ended)
        void close.then(ended)
      })
      expect(guard.asked).toHaveLength(1)
      expect(ended).not.toHaveBeenCalled()
      // Nothing that would be ignored meanwhile can be clicked.
      const applying = [...editor()!.querySelectorAll('button')].filter(button => /^(Apply|Apply & Edit Script…|Edit Script…|Opening…)$/.test(button.textContent!))
      expect(applying.map(button => button.disabled)).toEqual([true, true, true])
      await act(async () => { link(); expect(await Promise.all([save, close])).toEqual([true, true]) })
      expect(editor()).toBeNull()
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      const { executable, component: comp } = engine.items[0] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }
      expect(executable?.objectName ?? comp?.name).toBe('Renamed')
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      expect(openScript).toHaveBeenCalledTimes(how === 'Apply & Edit Script…' ? 1 : 0)
    })

    it.each(['Apply', 'Link', 'Apply & Edit Script…'])('stops the save that waits while %s cannot link it, and says why', async how => {
      let link!: () => void
      const guard = asking(), { editor, rename, choose, footer, press, applied, linkSharedScript } = await openEditor(true, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }) })
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      if (how === 'Link') await press(controlFlow ? 'Link Shared Script' : 'Link')
      else await footer(how)
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      let save!: Promise<boolean>
      await act(async () => { save = guard.dirty.dirtyCloseGuard.saveDocument(guard.ids()[0]!) })
      await act(async () => { link(); expect(await save).toBe(false) })
      expect(editor()!.textContent).toContain('The shared script is gone.')
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(applied()).toBeUndefined()
      expect(guard.ids()).toHaveLength(1)
    })

    it.each([
      ['another item with a new name that is not saved', false], ['its own item with a new name that is not saved', true]
    ])('is linked by the save before %s is asked for, which then opens', async (_name, own) => {
      let link!: () => void
      const guard = asking('save'), view = await openEditor(false, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }), ...(controlFlow ? { dtsId: '', secondDtsId: '' } : {}) })
      const { host, engine, properties, editor, choose, linkSharedScript, changeOutside } = view
      const canvas = () => getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
      const id = engine.items[own ? 0 : 1]!.id
      act(() => {
        if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: id, executableName: id }, 'exec:objectName', 'Sorted')
        else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: id, componentName: id }, 'dfComp:name', 'Sorted')
      })
      await choose('shared-scripts/Clean')
      if (own) await act(async () => { canvas().promoteScriptToShared!(id) })
      else await act(async () => { canvas().editSelected!(id) })
      expect(guard.asked).toHaveLength(1)
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      // Only then does the Control Flow read the package again, where a task has the DTSID that the save gave it.
      if (controlFlow) changeOutside()
      await act(async () => { link() })
      await vi.waitFor(() => expect(engine.items[own ? 0 : 1]!.id).not.toBe(id))
      if (own) return vi.waitFor(() => expect([...document.querySelectorAll('input')].map(input => input.value)).toContain('Sorted'))
      await vi.waitFor(() => expect(editor()?.textContent).toContain(controlFlow ? 'Execute SQL' : 'Aggregate'))
      expect([...editor()!.querySelectorAll('input')].map(input => input.value)).toContain('Sorted')
    })

    it.runIf(controlFlow).each([
      ['only a RefId', 'Package.PrecedenceConstraints[Go]', false], ['only a RefId, in a package changed outside', 'Package.PrecedenceConstraints[Go]', true],
      ['neither a DTSID nor a RefId, in a package changed outside', '', true]
    ])('is linked by the save before a constraint with %s is asked for, which then opens', async (_name, refId, outside) => {
      let link!: () => void
      const line: SsisPrecedenceConstraintDto = { id: refId || 'Package\\Child->Package\\Prepare', refId, dtsId: '', objectName: 'Go', fromRefId: 'Package\\Child', toRefId: 'Package\\Prepare', value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false }
      const guard = asking('save'), { host, properties, editor, rename, choose, linkSharedScript, changeOutside } = await openEditor(false, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }), dtsId: '', secondDtsId: '', line })
      act(() => { properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'Package\\Prepare', executableName: 'Prepare' }, 'exec:objectName', 'Sorted') })
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.editSelected!(undefined, line.id) })
      expect(guard.asked).toHaveLength(1)
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      if (outside) changeOutside()
      await act(async () => { link() })
      await vi.waitFor(() => expect(editor()?.textContent).toContain('Precedence Constraint'))
      expect(editor()!.textContent).toContain('Renamed')
      expect(editor()!.textContent).toContain('Sorted')
    })

    it.runIf(controlFlow)('saves each task under the DTSID that the save for the link gave it, also after another one took its name, and after Undo', async () => {
      const guard = asking(), { host, engine, properties, editor, choose, footer, applied, linkSharedScript, sentIds } = await openEditor(false, undefined, '', { guard, dtsId: '', secondDtsId: '' })
      const ids = engine.items.map(item => item.id) as [string, string]
      const set = (id: string, property: string, value: string) => act(() => { properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: id, executableName: id }, property, value) })
      set(ids[1], 'exec:delayValidation', 'True')
      await choose('shared-scripts/Clean')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledWith(expect.objectContaining({ targetId: '{given}' }))
      expect(applied()).toContain('ST_linked')
      set(ids[0], 'exec:objectName', 'Moved')
      set(ids[1], 'exec:objectName', 'Child')
      set(ids[0], 'exec:objectName', 'Prepare')
      const savePackage = async () => { await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('pkg:'))!) }); return sentIds.at(-1) }
      expect(await savePackage()).toEqual(['{given}', '{second}'])
      await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.undo!() })
      expect(await savePackage()).toEqual(['{given}', '{second}'])
    })

    it('is not linked anywhere once its editor is closed while the package is saved for it, and another item opens only after that', async () => {
      let save!: () => void
      const guard = asking(), { engine, properties, editor, choose, footer, press, linkSharedScript, applied, sentIds, saves } = await openEditor(false, undefined, '', { guard, saving: new Promise(resolve => { save = resolve }) })
      act(() => {
        if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'b' }, 'exec:description', 'Unsaved')
        else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' }, 'dfComp:description', 'Unsaved')
      })
      await choose('shared-scripts/Clean')
      await footer('Apply')
      if (controlFlow) expect(sentIds).toHaveLength(1)
      await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      await press('Discard & Close')
      expect(editor()).toBeNull()
      const openOther = () => act(async () => { if (controlFlow) engine.options.onDoubleClickNode('b'); else engine.options.dataFlow!.onDoubleClickComponent('b') })
      await openOther()
      expect(editor()).toBeNull()
      expect(guard.notices).toEqual([packageLinkedMessage])
      await act(async () => { save() })
      await vi.waitFor(() => expect(saves).toHaveLength(1))
      await act(async () => { await new Promise(resolve => setImmediate(resolve)) })
      expect(linkSharedScript).not.toHaveBeenCalled()
      expect(applied()).toBeUndefined()
      expect(editor()).toBeNull()
      await openOther()
      expect(editor()).not.toBeNull()
    })

    const describeOther = (properties: SsisPropertiesStore, text: string) => act(() => {
      if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'b' }, 'exec:description', text)
      else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' }, 'dfComp:description', text)
    })
    const typeDescription = (editor: HTMLElement, text: string) => act(async () => {
      const field = editor.querySelector<HTMLInputElement>(`input[aria-label="Script ${controlFlow ? 'Task' : 'Component'} Description"]`)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })

    /** Closes Varia, letting every unsaved change go. */
    const closeVaria = (guard: ReturnType<typeof asking>, closeWindow: () => void): Promise<void> => {
      const documents = new DocumentService((() => ({})) as never, {} as never, { emit: vi.fn(), on: () => ({ dispose: () => {} }) } as never)
      const files = new FileService(documents, { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: async () => new Map() } as never, { confirmClose: async () => ({ ok: true, value: 'discard' }), closeWindow, closeWindowCancelled: vi.fn() } as never)
      cleanups.push(() => { files.dispose(); documents.dispose() })
      return files.closeWindow(async () => {}, undefined, guard.dirty.dirtyCloseGuard)
    }

    it.each([
      ['the solution', 'Apply', false], ['the solution', 'Apply', true], ['the solution', 'Link', true], ['the solution', 'Apply & Edit Script…', true], ['Varia', 'Apply', false], ['Varia', 'Apply', true]
    ])('is not linked, and nothing is applied, when closing %s lets it go while the package is saved for it by %s (another change: %s)', async (closed, how, described) => {
      let save!: () => void
      const guard = asking('discard', 'discard', 'discard'), { engine, properties, editor, choose, footer, press, linkSharedScript, applied, openScript } = await openEditor(false, undefined, '', { guard, saving: new Promise(resolve => { save = resolve }) })
      describeOther(properties, 'Unsaved')
      await choose('shared-scripts/Clean')
      if (described) await typeDescription(editor()!, 'Let go')
      if (how === 'Link') await press(controlFlow ? 'Link Shared Script' : 'Link')
      else await footer(how)
      await vi.waitFor(() => expect(guard.links.isLocked(packageId)).toBe(true))
      let closing!: Promise<unknown>
      const closeWindow = vi.fn()
      if (closed === 'Varia') {
        await act(async () => { closing = closeVaria(guard, closeWindow).then(() => closeWindow.mock.calls.length === 1) })
      } else await act(async () => { closing = guard.dirty.confirmDirty(undefined, { commitDiscard: false }) })
      await act(async () => { save(); expect(await closing).toBe(true) })
      expect(linkSharedScript).not.toHaveBeenCalled()
      expect(openScript).not.toHaveBeenCalled()
      expect(applied()).toBeUndefined()
      expect(JSON.stringify(engine.items)).not.toContain('Let go')
    })

    it.each([['before', false], ['after', true]])('stays chosen, or shows as linked, when the close is canceled after it was let go %s the link was being written', async (_when, written) => {
      let go!: () => void
      const held = new Promise<void>(resolve => { go = resolve }), guard = asking('discard', 'cancel')
      const { properties, editor, choose, footer, linkSharedScript, applied } = await openEditor(false, undefined, '', { guard, ...(written ? { linking: held } : { saving: held }) })
      describeOther(properties, 'Unsaved')
      await typeDescription(editor()!, 'Kept')
      await choose('shared-scripts/Clean')
      await footer('Apply')
      if (written) await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      else await vi.waitFor(() => expect(guard.links.isLocked(packageId)).toBe(true))
      // Something that is asked about after the editor.
      guard.studio.registerDirtyDocument({ id: 'ssis-params:other', name: 'Project.params', revision: 1 }, async () => true)
      let closing!: Promise<boolean>
      await act(async () => { closing = guard.dirty.confirmDirty(undefined, { commitDiscard: false }) })
      await act(async () => { go(); expect(await closing).toBe(false) })
      expect(editor()!.querySelector<HTMLInputElement>('input[aria-label$=" Description"]')!.value).toBe('Kept')
      expect(editor()!.querySelector('.ssis-ed-footer')!.textContent).toContain('Apply & Edit Script…')
      expect(guard.ids().some(id => id.startsWith('ssis-editor:'))).toBe(true)
      if (written) await vi.waitFor(() => expect(editor()!.textContent).not.toContain('Not linked yet.'))
      else expect(editor()!.textContent).toContain('Not linked yet.')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })

    it('is still linked when its editor and then Varia are closed meanwhile, as that waits', async () => {
      let link!: () => void
      const guard = asking(), closeWindow = vi.fn(), { editor, choose, footer, press, linkSharedScript } = await openEditor(false, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }) })
      await choose('shared-scripts/Clean')
      await footer('Apply')
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      await footer('Cancel')
      await press('Discard & Close')
      expect(editor()).toBeNull()
      expect(guard.ids()).toEqual([])
      let closing!: Promise<void>
      await act(async () => { closing = closeVaria(guard, closeWindow); await new Promise(resolve => setImmediate(resolve)) })
      expect(guard.links.isLocked(packageId)).toBe(true)
      expect(closeWindow).not.toHaveBeenCalled()
      await act(async () => { link(); await closing })
      expect(closeWindow).toHaveBeenCalledTimes(1)
    })

    it('makes another editor of the package say why it cannot apply, only until the script is linked', async () => {
      let link!: () => void
      const guard = asking(), { editor, press, footer, engine } = await openEditor(false, undefined, '', { guard })
      const notice = () => editor()!.querySelector('.ssis-ed-confirm')?.textContent ?? ''
      let run!: Promise<void>
      const lock = () => act(async () => { run = guard.links.run(packageId, () => new Promise(resolve => { link = resolve })); await new Promise(resolve => setImmediate(resolve)) })
      const free = () => act(async () => { const freed = guard.links.whenFree(packageId); link(); await run; await freed })
      await lock()
      await press('Properties Grid')
      expect(notice()).toContain('A shared script is still being linked in this package.')
      expect(notice()).toContain('Close Editor')
      await free()
      expect(notice()).toBe('')
      await typeDescription(editor()!, 'Applied later')
      await lock()
      await footer('Apply')
      expect(notice()).toContain('A shared script is still being linked in this package.')
      expect(notice()).toContain('Discard & Close')
      expect(JSON.stringify(engine.items)).not.toContain('Applied later')
      // The window itself says it, so the main window does not.
      expect(guard.notices).toEqual([])
      await free()
      expect(notice()).toBe('')
      await footer('Apply')
      expect(editor()).toBeNull()
      expect(JSON.stringify(engine.items)).toContain('Applied later')
    })

    it('makes another editor wait for the next link as well, in what it says and in a save that a close asks for', async () => {
      const guard = asking('save'), { editor, press, engine } = await openEditor(false, undefined, '', { guard })
      const notice = () => editor()?.querySelector('.ssis-ed-confirm')?.textContent ?? ''
      const ends: (() => void)[] = [], runs: Promise<void>[] = []
      const ask = () => { runs.push(guard.links.run(packageId, () => new Promise(resolve => { ends.push(resolve) }))) }
      const settle = () => act(async () => { for (let n = 0; n < 5; n++) await new Promise(resolve => setImmediate(resolve)) })
      const end = async (n: number) => { await vi.waitFor(() => expect(ends).toHaveLength(n + 1)); await act(async () => { ends[n]!(); await runs[n] }) }
      await typeDescription(editor()!, 'Applied later')
      ask()
      ask()
      await settle()
      await press('Properties Grid')
      let closing!: Promise<boolean>
      await act(async () => { closing = guard.dirty.confirmPackageDirty(packageId) })
      await end(0)
      await vi.waitFor(() => expect(ends).toHaveLength(2))
      await settle()
      expect(notice()).toContain('A shared script is still being linked in this package.')
      expect(JSON.stringify(engine.items)).not.toContain('Applied later')
      await end(1)
      await vi.waitFor(() => expect(JSON.stringify(engine.items)).toContain('Applied later'))
      await act(async () => { await closing })
    })

    it.each(['Apply', 'Apply & Edit Script…'])('has the busy sign on %s and on nothing else while it is linked, and Cancel still works', async how => {
      let link!: () => void
      const { editor, choose, footer, linkSharedScript } = await openEditor(false, undefined, '', { linking: new Promise(resolve => { link = resolve }) })
      await choose('shared-scripts/Clean')
      await footer(how)
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      const busy = [...editor()!.querySelectorAll('button')].filter(button => button.querySelector('.codicon-loading')).map(button => button.textContent)
      expect(busy).toEqual(how === 'Apply' ? ['Apply'] : ['Edit Script…', 'Opening…'])
      expect(editor()!.textContent!.includes('Opening…')).toBe(how !== 'Apply')
      expect(editor()!.textContent).toContain('Linking the script…')
      expect(editor()!.textContent).not.toContain('Not linked yet.')
      await footer('Cancel')
      expect([...document.querySelectorAll('button')].some(button => button.textContent === 'Discard & Close')).toBe(true)
      await act(async () => { link() })
    })

    it('is linked in its own item when its editor is closed while it is linked', async () => {
      let link!: () => void
      const { engine, editor, choose, footer, press, linkSharedScript, applied } = await openEditor(false, undefined, '', { linking: new Promise(resolve => { link = resolve }) })
      await choose('shared-scripts/Clean')
      await footer('Apply')
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      await press('Discard & Close')
      await act(async () => { link() })
      await vi.waitFor(() => expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked'))
      expect(linkSharedScript).toHaveBeenCalledWith(expect.objectContaining({ targetId: controlFlow ? 'a' : `${flowRef}\\a` }))
      expect(JSON.stringify(engine.items[1])).not.toMatch(/S[TC]_linked/)
      expect(editor()).toBeNull()
    })

    it.each(['Apply', 'Apply & Edit Script…', 'Save'])('no longer shows why it could not be linked once %s is refused for a taken name', async how => {
      const guard = asking(), { editor, rename, choose, footer } = await openEditor(true, undefined, '', { guard })
      await choose('shared-scripts/Clean')
      await footer('Apply')
      expect(editor()!.textContent).toContain('The shared script is gone.')
      await rename(controlFlow ? 'Prepare' : 'b')
      expect(editor()!.textContent).toContain('The shared script is gone.')
      if (how === 'Save') await act(async () => { expect(await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids()[0]!)).toBe(false) })
      else await footer(how)
      expect(editor()!.textContent).not.toContain('The shared script is gone.')
      expect(editor()!.textContent).toContain('already exists in this scope.')
    })

    it('is linked and renamed by one save, and Undo leaves it linked', async () => {
      const guard = asking('save'), { host, engine, editor, rename, choose, applied } = await openEditor(false, undefined, '', { guard })
      const names = () => engine.items.map(item => { const { executable, component: comp } = item as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }; return executable?.objectName ?? comp?.name })
      const before = names()
      await choose('shared-scripts/Clean')
      await rename('Renamed')
      await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(true) })
      expect(editor()).toBeNull()
      expect(names()).toEqual(['Renamed', before[1]])
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.undo!() })
      expect(names()).toEqual(before)
      // The package has the link, which Undo does not take back.
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })

    it.each([
      ['is linked', 'link', false], ['cannot be linked', 'fail', false], ['is linked after its editor was closed', 'close', false], ['is not linked, as its editor was closed during the save', 'closeInSave', false],
      ...(controlFlow ? [['is linked, with a session store', 'link', true], ['cannot be linked, with a session store', 'fail', true]] as const : [])
    ] as const)('keeps the package as it is until it %s, and lets go of it then', async (_end, end, stored) => {
      let go!: () => void
      const held = new Promise<void>(resolve => { go = resolve }), guard = asking(), inSave = end === 'closeInSave'
      const view = await openEditor(end === 'fail', undefined, '', { guard, ...(inSave ? { saving: held } : { linking: held }), ...(stored ? { sessions: sessionStore({ ...guard.studio, savePackageGraph: async () => ({}) }) } : {}) })
      const { host, engine, properties, editor, choose, footer, press, linkSharedScript, applied, saves } = view
      const controller = () => getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
      const source = () => properties.liveSource(controlFlow ? liveSourceKeyForPackage(packageId) : liveSourceKeyForDataFlow(packageId, flowId))!
      const describeItem = (text: string) => controlFlow
        ? source().apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'b' }, 'exec:description', text)
        : source().apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' }, 'dfComp:description', text)
      const state = () => JSON.stringify(engine.items.map(item => { const { id, x, y, executable, component: comp } = item as unknown as Placed & { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }; return [id, x, y, executable ?? comp] }))
      act(() => { describeItem('First') })
      act(() => { describeItem('Second') })
      await act(async () => { controller().undo!() })
      // The save of the link would otherwise have nothing to write.
      expect(guard.ids()).toHaveLength(1)
      await choose('shared-scripts/Clean')
      await footer('Apply')
      if (inSave) await vi.waitFor(() => expect(guard.links.isLocked(packageId)).toBe(true))
      else await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      if (end === 'close' || inSave) {
        await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
        await press('Discard & Close')
        expect(editor()).toBeNull()
      }
      const add = () => { host.querySelector(designers.find(item => item.designer === designer)!.kind)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) }
      const drop = () => {
        const mime = controlFlow ? 'application/x-varia-ssis-kind' : 'application/x-varia-ssis-df-toolbox', event = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
        Object.defineProperty(event, 'dataTransfer', { value: { types: [mime], dropEffect: 'none', getData: (wanted: string) => wanted !== mime ? '' : controlFlow ? 'ScriptTask' : 'Sort' } })
        host.querySelector('[data-ssis-canvas]')!.dispatchEvent(event)
      }
      const attempts: Record<string, () => void> = {
        'a property': () => { describeItem('Now') }, undo: () => controller().undo!(), redo: () => controller().redo!(), 'a deletion': () => controller().deleteSelection!('b'), 'the layout': () => controller().autoLayout!(),
        'a move': () => engine.options.onCommitDrag(40, 30, undefined, new Set(['b'])), 'a new name': () => controller().renameSelected!('b'), 'another editor': () => controller().editSelected!('b'), 'the code': () => controller().editScript!('a'),
        promoting: () => controller().promoteScriptToShared!('a'), 'the Toolbox': add, 'a drop': drop,
        ...(controlFlow
          ? { 'a new line': () => engine.options.onConnect('a', 'b') }
          : { 'a new path': () => engine.options.dataFlow!.onConnectPath('a', false, 'b') })
      }
      const before = state(), shown = editor() !== null
      for (const [name, attempt] of Object.entries(attempts)) {
        const told = guard.notices.length
        await act(async () => { attempt() })
        expect(state(), name).toBe(before)
        expect(engine.drawn, name).toEqual([])
        expect(guard.notices.slice(told), name).toEqual([packageLinkedMessage])
        expect(editor() !== null, name).toBe(shown)
        expect(host.querySelector('.ssis-canvas-inline-rename'), name).toBeNull()
      }
      const saved = saves.length
      await act(async () => { controller().save!() })
      expect(saves).toHaveLength(saved)
      await act(async () => { go() })
      await vi.waitFor(() => expect(guard.links.isLocked(packageId)).toBe(false))
      await act(async () => { await guard.links.whenFree() })
      if (end === 'fail') {
        expect(editor()!.textContent).toContain('The shared script is gone.')
        await choose('shared-scripts/Audit')
        await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
        await press('Discard & Close')
      }
      await vi.waitFor(() => expect(editor()).toBeNull())
      if (end === 'link' || end === 'close') expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      else expect(applied()).toBeUndefined()
      const told = guard.notices.length
      await act(async () => { describeItem('After') })
      expect(state()).toContain('After')
      await act(async () => { controller().undo!() })
      expect(state()).not.toContain('After')
      expect(guard.notices).toHaveLength(told)
    })

    // A package that cannot be read takes the Control Flow and its editor away, so Retry is for a Data Flow.
    it.each(controlFlow ? [['a reload', false]] as const : [['a reload', false], ['Retry', true]] as const)('is linked after %s that was reading the package when Apply was pressed', async (_name, retried) => {
      let read: (() => void) | undefined, hold = false, fail = false
      const reading = () => fail ? Promise.reject(new Error('The package is not valid XML.')) : hold ? new Promise<void>(resolve => { read = resolve }) : undefined
      const { editor, choose, footer, press, linkSharedScript, applied, changeStudio } = await openEditor(false, undefined, '', { reading })
      const reload = () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } }) }
      await choose('shared-scripts/Clean')
      if (retried) {
        fail = true
        reload()
        await act(async () => {})
        fail = false
        hold = true
        await press('Retry')
      } else {
        hold = true
        reload()
      }
      await vi.waitFor(() => expect(read).toBeDefined())
      await footer('Apply')
      expect(linkSharedScript).not.toHaveBeenCalled()
      hold = false
      await act(async () => { read!() })
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })

    it.runIf(!controlFlow)('is linked after the read that brings back its Data Flow, which is not on screen', async () => {
      let read: (() => void) | undefined, hold = false
      const { editor, choose, footer, linkSharedScript, changeView, changeStudio } = await openEditor(false, undefined, '', { reading: () => hold ? new Promise<void>(resolve => { const last = read; read = () => { last?.(); resolve() } }) : undefined })
      await choose('shared-scripts/Clean')
      changeView({ dataFlowTasks: [loadTask, task('other', 'Other', 'DataFlow')], activeTaskId: 'other' })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.some(item => item.options.dataFlow && item.items.length === 1)).toBe(true) })
      hold = true
      changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } })
      changeView({ packageReloadSeq: 1 })
      await vi.waitFor(() => expect(read).toBeDefined())
      await footer('Apply')
      hold = false
      await act(async () => { read!() })
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
    })

    describe('while the user goes on elsewhere', () => {
      /** The window of the editor, as the page sees it. */
      const editorWindow = () => {
        const child = { document: document.implementation.createHTMLDocument(''), closed: false, innerWidth: 1000, innerHeight: 700, addEventListener: vi.fn(), removeEventListener: vi.fn(), focus: vi.fn(), close: () => { child.closed = true } }
        return child as unknown as Window
      }
      const start = async (now: 'typing' | 'idle' | 'away') => {
        let link!: () => void
        const opener = document.body.appendChild(document.createElement('button')), filter = document.body.appendChild(document.createElement('input'))
        cleanups.push(() => { opener.remove(); filter.remove() })
        const main = windows.add(window)
        cleanups.push(() => main.dispose())
        window.dispatchEvent(new Event('pointerdown'))
        opener.focus()
        const child = editorWindow(), view = await openEditor(false, undefined, '', { child, linking: new Promise(resolve => { link = resolve }) })
        await view.choose('shared-scripts/Clean')
        await view.footer('Apply')
        await vi.waitFor(() => expect(view.linkSharedScript).toHaveBeenCalledTimes(1))
        if (now === 'away') for (const page of [document, child.document]) vi.spyOn(page, 'hasFocus').mockReturnValue(false)
        else window.dispatchEvent(new Event('pointerdown'))
        if (now === 'typing') { filter.focus(); filter.value = 'sequence co' } else opener.blur()
        const raised = vi.spyOn(window, 'focus').mockImplementation(() => {})
        await act(async () => { link() })
        await vi.waitFor(() => expect(child.closed).toBe(true))
        return { opener, filter, raised }
      }

      it('leaves the focus in the field it is typed in once it is linked, and raises no window', async () => {
        const { filter, raised } = await start('typing')
        expect(document.activeElement).toBe(filter)
        expect(filter.value).toBe('sequence co')
        expect(raised).not.toHaveBeenCalled()
      })

      it.each([['nothing has it', 'idle'], ['the user is in another program', 'away']] as const)('gives the focus back once it is linked if %s, and raises no window', async (_name, now) => {
        const { opener, raised } = await start(now)
        expect(document.activeElement).toBe(opener)
        expect(raised).not.toHaveBeenCalled()
      })
    })

    describe('and a value typed in Properties meanwhile', () => {
      const start = async (linkFails = false, answers: Parameters<typeof asking> = []) => {
        let link!: () => void
        const guard = asking(...answers), view = await openEditor(linkFails, undefined, '', { guard, pane: true, linking: new Promise(resolve => { link = resolve }) })
        const { host, engine, properties, notifications } = view
        const target = (id: string): SsisPropertyTarget => controlFlow ? { kind: 'executable', packageId, executableId: id, executableName: id } : { kind: 'dfComponent', packageId, taskId: flowId, componentId: id, componentName: id }
        act(() => { properties.pick(target('b')) })
        const field = () => host.querySelector<HTMLInputElement>('.ssis-properties-pane .ssis-props-val :is(input, textarea)[aria-label="Description"]')!
        const type = (text: string) => act(async () => {
          field().focus()
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field()), 'value')!.set!.call(field(), text)
          field().dispatchEvent(new Event('input', { bubbles: true }))
        })
        await view.choose('shared-scripts/Clean')
        await view.footer('Apply')
        await vi.waitFor(() => expect(view.linkSharedScript).toHaveBeenCalledTimes(1))
        await type('Typed')
        await act(async () => { field().blur() })
        expect(guard.notices).toEqual([typedValueWaitsMessage])
        expect(field().value).toBe('Typed')
        const description = () => { const { executable, component: comp } = engine.items[1] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }; return (executable ?? comp)!.description }
        expect(description()).toBeUndefined()
        const lost = () => notifications.notify!.mock.calls.map(([notice]) => notice.message as string).filter(message => message.startsWith('The value typed in Description was not applied.'))
        return { ...view, guard, target, field, type, description, lost, end: () => act(async () => { link(); await guard.links.whenFree(packageId) }) }
      }

      it.each([['is linked', false], ['cannot be linked', true]])('applies it once the script %s', async (_end, fails) => {
        const { field, description, guard, lost, end } = await start(fails)
        await end()
        await vi.waitFor(() => expect(description()).toBe('Typed'))
        expect(field().value).toBe('Typed')
        expect(guard.ids().some(id => !id.startsWith('ssis-editor:'))).toBe(true)
        expect(lost()).toEqual([])
      })

      it.each(['the canvas', 'Properties'])('writes it with a save from %s that waited as well', async from => {
        const { host, description, guard, end } = await start()
        if (from === 'Properties') await act(async () => { void guard.dirty.saveAllDirty() })
        else await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.save!() })
        await end()
        await vi.waitFor(() => expect(guard.ids()).toEqual([]))
        expect(description()).toBe('Typed')
      })

      it('is asked about by a close that waited as well', async () => {
        const { guard, end } = await start(false, ['save', 'cancel'])
        let closing!: Promise<boolean>
        await act(async () => { closing = guard.dirty.confirmDirty() })
        await end()
        await act(async () => { expect(await closing).toBe(false) })
        expect(guard.asked).toHaveLength(2)
      })

      it('leaves out what is typed on, until its field is left', async () => {
        const { type, field, description, end } = await start()
        await type('Typed on')
        await end()
        expect(description()).toBeUndefined()
        expect(field().value).toBe('Typed on')
        await act(async () => { field().blur() })
        expect(description()).toBe('Typed on')
      })

      it('says so when another item was chosen before that', async () => {
        const { properties, target, guard, description, field, lost, end } = await start()
        expect(guard.notice()).toBe(typedValueWaitsMessage)
        act(() => { properties.pick(target('a')) })
        expect(lost()).toHaveLength(1)
        // The notice that it will be applied does not stay beside that.
        expect(guard.notice()).toBe('')
        await end()
        expect(description()).toBeUndefined()
        expect(field().value).toBe('')
        expect(lost()).toHaveLength(1)
      })
    })

    it.runIf(controlFlow)('keeps the event handlers as they are while it is linked, and the package free once its tab is closed', async () => {
      let link!: () => void
      const guard = asking(), { host, unmount, choose, footer, linkSharedScript } = await openEditor(false, undefined, '', { guard, linking: new Promise(resolve => { link = resolve }) })
      const press = (label: string) => act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.ssis-eh-bar button')].find(button => button.textContent === label)!.click() })
      await act(async () => { host.querySelector<HTMLElement>('[role="tab"][title="Event Handlers"]')!.click() })
      await press('Create Handler')
      await choose('shared-scripts/Clean')
      await footer('Apply')
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      await press('Delete Handler')
      expect(host.querySelector('.ssis-eh-delete')).not.toBeNull()
      const event = host.querySelector<HTMLSelectElement>('select[aria-label="Event Handler Type"]')!
      await act(async () => { event.value = [...event.options].find(option => option.value !== event.value)!.value; event.dispatchEvent(new Event('change', { bubbles: true })) })
      await press('Create Handler')
      expect(host.querySelector('.ssis-eh-delete')).toBeNull()
      expect(guard.notices).toEqual([packageLinkedMessage, packageLinkedMessage])
      unmount()
      expect(guard.links.isLocked(packageId)).toBe(true)
      await act(async () => { link(); await guard.links.whenFree(packageId) })
      expect(guard.links.isLocked(packageId)).toBe(false)
    })

    it('cannot be changed in its editor while it is linked, and the focus stays', async () => {
      let link!: () => void
      const { editor, choose, footer, linkSharedScript, engine } = await openEditor(false, undefined, '', { linking: new Promise(resolve => { link = resolve }) })
      const field = () => editor()!.querySelector<HTMLInputElement>(`input[aria-label="Script ${controlFlow ? 'Task' : 'Component'} Description"]`)!
      const type = (text: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
        field().dispatchEvent(new Event('input', { bubbles: true }))
      })
      await choose('shared-scripts/Clean')
      await type('Before')
      await footer('Apply')
      await vi.waitFor(() => expect(linkSharedScript).toHaveBeenCalledTimes(1))
      field().focus()
      expect(field().dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: 'D' }))).toBe(false)
      await type('During')
      expect(field().value).toBe('Before')
      expect(document.activeElement).toBe(field())
      expect(editor()!.querySelector('.ssis-ed-shell')!.getAttribute('aria-busy')).toBe('true')
      await act(async () => { link() })
      await vi.waitFor(() => expect(editor()).toBeNull())
      const { executable, component: comp } = engine.items[0] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }
      expect((executable ?? comp)!.description).toBe('Before')
    })

    it('leaves the earlier changes of a saved canvas to Undo', async () => {
      const { host, engine, properties, choose, footer, applied, saves } = await openEditor()
      const description = () => { const { executable, component: comp } = engine.items[1] as unknown as { executable?: SsisExecutableDto; component?: SsisDataFlowComponentDto }; return (executable ?? comp)!.description }
      act(() => {
        if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'b' }, 'exec:description', 'Earlier')
        else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' }, 'dfComp:description', 'Earlier')
      })
      await choose('shared-scripts/Clean')
      await footer('Apply')
      expect(saves).toEqual([true])
      expect(description()).toBe('Earlier')
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      const canvas = () => getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
      await act(async () => { canvas().undo!() })
      expect(description()).toBeUndefined()
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })

    it.each(controlFlow ? [['', false], [', with a session store', true]] as const : [['', false]] as const)('reads what another program changed in the package before the link%s', async (_with, stored) => {
      const guard = asking('save'), graphSaves: { readonly baseSha256?: string }[] = []
      const store = stored ? sessionStore({ ...guard.studio, savePackageGraph: async (input: { readonly baseSha256?: string }) => { graphSaves.push(input); return {} } }) : undefined
      const { host, engine, properties, choose, applied, changeOutside, saves } = await openEditor(false, undefined, '', { guard, ...(store ? { sessions: store } : {}) })
      const describeItem = (id: string, text: string) => act(() => {
        if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: id, executableName: id }, 'exec:description', text)
        else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: id, componentName: id }, 'dfComp:description', text)
      })
      const saveAll = async () => { for (const id of guard.ids()) await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(id) }) }
      describeItem('b', 'Earlier')
      await saveAll()
      const opened = store?.get(packageId)?.graphMeta?.fileSha256
      changeOutside()
      await choose('shared-scripts/Clean')
      await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(true) })
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
      expect(engine.items.map(item => item.id)).toEqual(['a', 'b', 'z'])
      describeItem('b', 'Later')
      // No state that Undo can bring back is without the other program's change.
      const canvas = getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
      for (let step = 0; step < 3; step++) await act(async () => { canvas.undo!() })
      expect(engine.items.map(item => item.id)).toEqual(['a', 'b', 'z'])
      describeItem('b', 'Later')
      await saveAll()
      if (!store) return expect(saves).toEqual([true, true])
      const [first, second] = graphSaves.map(input => input.baseSha256)
      expect(first).toBe(opened)
      expect(second).not.toBe(opened)
    })

    it.runIf(controlFlow)('opens the code of a task that gets its first DTSID by the save for the link', async () => {
      const { properties, editor, choose, footer, linkSharedScript, openScript } = await openEditor(false, undefined, '', { dtsId: '' })
      act(() => { properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'b' }, 'exec:description', 'Unsaved') })
      await choose('shared-scripts/Clean')
      await footer('Apply & Edit Script…')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(openScript).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: 'shared-scripts/Clean', targetId: '{given}' }))
    })

    it.runIf(!controlFlow)('writes the place of a component that a link makes taller, once the link has ended', async () => {
      const guard = asking(), written: boolean[] = []
      const savePackageLayout = vi.fn(async (_input: { readonly layout: SsisPackageGraphDto['layout'] }) => { written.push(guard.links.isLocked(packageId)); return {} })
      const sessions = sessionStore({ savePackageLayout }, guard.links)
      const { editor, choose, footer, at, engine } = await openEditor(false, undefined, '', { guard, sessions, linkedColumns: 40 })
      const below = at('b'), before = at('a')
      await choose('shared-scripts/Clean')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      await vi.waitFor(() => expect(savePackageLayout).toHaveBeenCalled())
      expect(engine.items.find(item => item.id === 'a')!.height).toBeGreaterThan(180)
      expect(at('b')).toEqual(below)
      expect(at('a')).not.toEqual(before)
      expect(written).toEqual([false])
      expect(savePackageLayout.mock.lastCall![0].layout.dataFlows[flowRef]!.nodes[`${flowRef}\\a`]).toMatchObject(at('a'))
    })

    it.runIf(!controlFlow)('opens the code of its component after a switch to another Data Flow', async () => {
      const { editor, changeView, choose, footer, linkSharedScript, openScript } = await openEditor()
      await choose('shared-scripts/Clean')
      changeView({ dataFlowTasks: [loadTask, task('other', 'Other', 'DataFlow')], activeTaskId: 'other' })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.some(item => item.options.dataFlow && item.items.length === 1)).toBe(true) })
      await footer('Apply & Edit Script…')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(openScript).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: 'shared-scripts/Clean', scriptName: 'a' }))
    })

    it('saves nothing for an item that is no longer on the canvas', async () => {
      const guard = asking('save'), { host, editor, choose, linkSharedScript } = await openEditor(false, undefined, '', { guard })
      await choose('shared-scripts/Clean')
      await act(async () => { getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!.deleteSelection!('a') })
      const unsaved = guard.ids()
      await act(async () => { expect(await guard.dirty.dirtyCloseGuard.saveDocument(unsaved.find(id => id.startsWith('ssis-editor:'))!)).toBe(false) })
      expect(editor()!.textContent).toContain('is no longer on the canvas. Undo its deletion there to link the script.')
      expect(linkSharedScript).not.toHaveBeenCalled()
      expect(guard.ids()).toEqual(unsaved)
    })

    it.runIf(!controlFlow)('stays a change of its component when the only Data Flow Task is deleted, and says why it is not linked', async () => {
      const guard = asking('save'), { editor, changeView, choose, linkSharedScript } = await openEditor(false, undefined, '', { guard })
      await choose('shared-scripts/Clean')
      const unsaved = guard.ids()
      expect(unsaved).toHaveLength(1)
      changeView({ dataFlowTasks: [], activeTaskId: null })
      await act(async () => {})
      expect(guard.ids()).toEqual(unsaved)
      expect(editor()!.textContent).toContain('Unsaved')
      await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(false) })
      expect(guard.asked).toHaveLength(1)
      expect(editor()!.textContent).toContain('This component is no longer on the canvas. Undo its deletion there to link the script.')
      expect(linkSharedScript).not.toHaveBeenCalled()
      expect(guard.ids()).toEqual(unsaved)
    })

    it('is not linked again by Apply once its own button did', async () => {
      const { editor, choose, footer, press, applied, linkSharedScript } = await openEditor()
      await choose('shared-scripts/Clean')
      await press(controlFlow ? 'Link Shared Script' : 'Link')
      await vi.waitFor(() => expect(editor()!.textContent).toContain('Linked to shared-scripts/Clean.'))
      await vi.waitFor(() => expect(editor()!.textContent).not.toContain('Not linked yet.'))
      expect(editor()!.textContent).not.toContain('Unsaved')
      await footer('Apply')
      expect(editor()).toBeNull()
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })

    it('leaves its editor following the item once its own button linked it, and not before', async () => {
      let end!: () => void
      const { properties, editor, choose, press } = await openEditor(false, undefined, '', { linking: new Promise(resolve => { end = resolve }) })
      const source = properties.liveSource(controlFlow ? liveSourceKeyForPackage(packageId) : liveSourceKeyForDataFlow(packageId, flowId))!
      const rename = (from: string, to: string, id = 'a') => act(() => {
        if (controlFlow) source.apply({ kind: 'executable', packageId, executableId: id, executableName: from }, 'exec:objectName', to)
        else source.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: id, componentName: from }, 'dfComp:name', to)
      })
      const name = () => editor()!.querySelector<HTMLInputElement>(`input[aria-label="Script ${controlFlow ? 'Task' : 'Component'} Name"]`)!.value
      await choose('shared-scripts/Clean')
      rename(controlFlow ? 'Child' : 'a', 'Renamed')
      // The choice is a change of the editor, which then keeps what it shows.
      expect(name()).toBe(controlFlow ? 'Child' : 'a')
      await press(controlFlow ? 'Link Shared Script' : 'Link')
      expect(name()).toBe(controlFlow ? 'Child' : 'a')
      await act(async () => { end() })
      await vi.waitFor(() => expect(editor()!.textContent).toContain('Linked to shared-scripts/Clean.'))
      await vi.waitFor(() => expect(name()).toBe('Renamed'))
      expect(editor()!.textContent).not.toContain('Unsaved')
      // The save before the link gave the component another id.
      rename('Renamed', 'Later', controlFlow ? 'a' : `${flowRef}\\Renamed`)
      expect(name()).toBe('Later')
    })

    it('is known to be linked by its own button also under a new name from Properties, without a DTSID before', async () => {
      const { properties, editor, choose, footer, press, applied, linkSharedScript } = await openEditor(false, undefined, '', { dtsId: '' })
      act(() => {
        if (controlFlow) properties.liveSource(liveSourceKeyForPackage(packageId))!.apply({ kind: 'executable', packageId, executableId: 'Package\\Child', executableName: 'Child' }, 'exec:objectName', 'Renamed')
        else properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:name', 'Renamed')
      })
      await choose('shared-scripts/Clean')
      await press(controlFlow ? 'Link Shared Script' : 'Link')
      await vi.waitFor(() => expect(editor()!.textContent).toContain('Linked to shared-scripts/Clean.'))
      await vi.waitFor(() => expect(editor()!.textContent).not.toContain('Not linked yet.'))
      expect(editor()!.textContent).not.toContain('Unsaved')
      await footer('Apply')
      await vi.waitFor(() => expect(editor()).toBeNull())
      expect(linkSharedScript).toHaveBeenCalledTimes(1)
      expect(applied()).toContain(controlFlow ? 'ST_linked' : 'SC_linked')
    })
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

  it('selects the first item with an arrow key, and steps to the next and the previous one', async () => {
    const { engine, host, at } = await mountDesigner(designer)
    const start = [at('a'), at('b')], canvas = getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId)!
    const step = async (move: () => void) => { await act(async () => { move() }); return [...engine.selected] }
    // Read out, since the focus stays on the canvas. A status that comes with its text is not, so it is there before.
    const spoken = engine.options.dataFlow ? host.querySelector('.ssis-df-canvas-wrap [data-ssis-selected-name]')! : host.querySelector('[data-ssis-canvas] [data-ssis-selected-name]')!
    expect([spoken.getAttribute('role'), spoken.textContent]).toEqual(['status', ''])
    expect(await step(() => canvas.nudgeSelection!(0, 8))).toEqual(['a'])
    expect([at('a'), at('b')]).toEqual(start)
    expect(spoken.textContent).toBe(engine.options.dataFlow ? 'a' : 'Child')
    // The same press goes on: it moves nothing. The next one does.
    await step(() => canvas.nudgeSelection!(0, 8, true))
    expect([at('a'), at('b')]).toEqual(start)
    await step(() => canvas.nudgeSelection!(8, 0))
    await step(() => canvas.nudgeSelection!(8, 0, true))
    expect(at('a')).toEqual({ x: start[0]!.x + 16, y: start[0]!.y })
    // The second one is below the canvas, which shows 240 px, or cut off by its edge.
    const cameras = engine.cameras.length
    expect(await step(() => canvas.selectBeside!(1))).toEqual(['b'])
    expect(engine.cameras.length).toBeGreaterThan(cameras)
    expect(host.querySelector('.ssis-sel-title')?.textContent).toBe(engine.options.dataFlow ? 'b' : 'Prepare')
    expect(spoken.isConnected).toBe(true)
    expect(spoken.textContent).toBe(engine.options.dataFlow ? 'b' : 'Prepare')
    // Nothing follows the last one.
    expect(await step(() => canvas.selectBeside!(1))).toEqual(['b'])
    expect(await step(() => canvas.selectBeside!(-1))).toEqual(['a'])
    if (designer === 'Control Flow') await act(async () => { engine.options.onSelectNodes(new Set()) })
    else await act(async () => { engine.options.dataFlow!.onSelectComponents(new Set()) })
    expect(await step(() => canvas.selectBeside!(-1))).toEqual(['b'])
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

  it('asks to save a new Data Flow before refreshing metadata for its source', async () => {
    const refreshMetadata = vi.fn()
    const { host, press, engine } = await mountDesigner('Data Flow', nightly, 0, {
      studio: { loadDataFlow: async () => { throw new Error('Data Flow task was not found') }, refreshMetadata },
      view: { packageDirty: true }
    })
    await act(async () => { host.querySelector('[data-ssis-df-toolbox-kind="OleDbSource"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(engine.items).toHaveLength(1)
    act(() => engine.options.dataFlow!.onSelectComponents(new Set([engine.items[0]!.id])))
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    expect(refreshMetadata).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Save the package')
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

  it('keeps the traced column when its component is renamed on the canvas, and when that is undone and redone', async () => {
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
    act(() => canvas.redo())
    expect(columnLineage.binding!.activeLineageId).toBe(after)
  })

  describe('a metadata refresh and the changes it finds', () => {
    const start = async () => {
      const other = { ...flow, taskId: 'other', taskRefId: 'Package\\Other', taskName: 'Other', components: ['x', 'y', 'z'].map(id => component(id, 'Sort')) }
      const refreshMetadata = vi.fn(async () => ({ ok: true, status: 'succeeded', engine: 'none', componentId: 'a', message: 'Refreshed', warnings: [], dataFlow: flow }))
      const planSchemaPropagation = vi.fn(async () => ({ plan: schemaPlan, dataFlow: flow })), applySchemaPropagation = vi.fn(async () => ({ dataFlow: flow, appliedCount: 1, remainingPlan: { totalCount: 0 } }))
      const guard = asking(), view = await mountDesigner('Data Flow', nightly, 2, {
        bind: guard.bind, view: { dataFlowTasks: [loadTask, task('other', 'Other', 'DataFlow')] },
        studio: { ...guard.studio, loadDataFlow: async ({ taskId }: { taskId: string }) => taskId === 'other' ? other : flow, refreshMetadata, planSchemaPropagation, applySchemaPropagation }
      })
      const show = async (activeTaskId: string, items: number) => {
        view.changeView({ activeTaskId })
        await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items).toHaveLength(items) })
      }
      await show('other', 3)
      await show(flowId, 2)
      await view.press('Refresh Metadata')
      await view.press('Run Metadata Refresh')
      act(() => view.columnLineage.binding!.onOpenPropagationDrawer!())
      await view.press('Refresh Metadata')
      const requests = [refreshMetadata, planSchemaPropagation, applySchemaPropagation]
      expect(requests.map(request => request.mock.calls.length)).toEqual([1, 1, 0])
      for (const request of requests) request.mockClear()
      return { ...view, guard, show, sent: () => requests.flatMap(request => request.mock.calls), unsaved: guard.ids() }
    }

    it('leaves the next task free to refresh while the old response is outstanding', async () => {
      let finish!: () => void
      const pending = new Promise<void>(resolve => { finish = resolve })
      const refreshMetadata = vi.fn(async () => {
        await pending
        return { ok: false, message: 'Discard this old response' }
      })
      const other = { ...flow, taskId: 'other', taskRefId: 'Package\\Other', taskName: 'Other' }
      const { host, press, changeView } = await mountDesigner('Data Flow', nightly, 2, {
        view: { dataFlowTasks: [loadTask, task('other', 'Other', 'DataFlow')] },
        studio: { refreshMetadata, loadDataFlow: async ({ taskId }: { taskId: string }) => taskId === 'other' ? other : flow }
      })
      await press('Refresh Metadata')
      await press('Run Metadata Refresh')
      expect(refreshMetadata).toHaveBeenCalledTimes(1)
      await act(async () => { changeView({ activeTaskId: 'other' }) })
      await press('Refresh Metadata')
      await act(async () => { finish() })
      const drawer = host.querySelector('.ssis-df-refresh-drawer')!
      expect(drawer.textContent).toContain('Run Metadata Refresh')
      expect(host.textContent).not.toContain('Discard this old response')
    })

    it.each(['refresh', 'planning'])('discards a late result after deleting the target during %s', async phase => {
      let finish!: () => void
      const pending = new Promise<void>(resolve => { finish = resolve })
      const refreshMetadata = vi.fn(async () => {
        if (phase === 'refresh') await pending
        return { ok: true, status: 'succeeded', engine: 'none', componentId: 'a', message: 'Stale result', warnings: [], dataFlow: flow }
      })
      const planSchemaPropagation = vi.fn(async () => {
        await pending
        throw new Error('Plan unavailable')
      })
      const { host, engine, press } = await mountDesigner('Data Flow', nightly, 2, { studio: { refreshMetadata, planSchemaPropagation } })
      await press('Refresh Metadata')
      await press('Run Metadata Refresh')
      expect(refreshMetadata).toHaveBeenCalledTimes(1)
      const plans = phase === 'planning' ? 1 : 0
      expect(planSchemaPropagation).toHaveBeenCalledTimes(plans)
      await act(async () => {
        getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!.deleteSelection!('a')
      })
      expect(engine.items.map(item => item.id)).toEqual(['b'])
      await act(async () => { finish() })
      expect(planSchemaPropagation).toHaveBeenCalledTimes(plans)
      expect(engine.items.map(item => item.id)).toEqual(['b'])
      expect(host.textContent).not.toContain('Stale result')
    })

    it('drops the refresh selection when switching tasks and when deleting the component', async () => {
      const { host, show, press, sent } = await start()
      const target = () => host.querySelector<HTMLSelectElement>('[aria-label="Metadata Refresh Target Component"]')
      expect(target()?.value).toBe('a')
      await show('other', 3)
      expect(target()).toBeNull()
      await press('Refresh Metadata')
      expect(target()?.value).toBe('x')
      await act(async () => {
        getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!.deleteSelection!('x')
      })
      expect(target()).toBeNull()
      expect(sent()).toEqual([])
    })

    it.each(['Run Metadata Refresh', 'Apply Selected (1)'])('are refused while a script is being linked: %s', async button => {
      const { guard, press, show, sent, unsaved } = await start()
      let link!: () => void
      const linked = guard.links.run(packageId, () => new Promise<void>(resolve => { link = resolve }))
      await press(button)
      expect(guard.notices).toEqual([packageLinkedMessage])
      await show('other', 3)
      await act(async () => { link(); await linked; await guard.links.whenFree(packageId) })
      expect(sent()).toEqual([])
      expect(guard.ids()).toEqual(unsaved)
    })

    it.each(['Run Metadata Refresh', 'Apply Selected (1)'])('change no other Data Flow that is shown before they begin: %s', async button => {
      const { guard, press, show, sent, unsaved } = await start()
      let begin!: () => void
      const held = new Promise<void>(resolve => { begin = resolve }), after = guard.links.after.bind(guard.links)
      vi.spyOn(guard.links, 'after').mockImplementation(async (id, work) => { await held; return after(id, work) })
      await press(button)
      expect(guard.links.after).toHaveBeenCalledTimes(1)
      await show('other', 3)
      await act(async () => { begin() })
      expect(sent()).toEqual([])
      expect(guard.ids()).toEqual(unsaved)
    })
  })

  it.each([['its own', false], ['the durable', true]])('finds a renamed component in the package again after a save and an undo, with %s session', async (_, durable) => {
    // Like the backend: the id says which component of the package is meant, or else the RefId, and only the package has the code.
    const ref = (name: string) => `${flowRef}\\${name}`
    let disk = ['Email', 'Load'].map(name => ({ refId: ref(name), name, code: `code of ${name}` })), answer = Promise.resolve()
    const code = () => disk.map(item => [item.name, item.code])
    const onDisk = () => ({ ...flow, components: disk.map(({ refId, name }) => ({ ...component(name, 'Sort'), id: refId, refId })), taskLayout: { nodes: {}, annotations: [] } })
    const saveDataFlow = vi.fn(async ({ components }: { components: readonly { readonly id: string; readonly refId: string; readonly name: string }[] }) => {
      const before = new Map(disk.map(item => [item.refId, item.code]))
      disk = components.map(({ id, refId, name }) => ({ refId, name, code: before.get(id) ?? before.get(refId) ?? 'none' }))
      const dataFlow = onDisk()
      await answer
      return { dataFlow }
    })
    const { engine, host, press } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: async () => onDisk(), saveDataFlow }, ...(durable ? { sessions: sessionStore({ saveDataFlow }) } : {}) })
    const controller = () => getSsisCanvasController(host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!
    const step = (name: 'undo' | 'redo' | 'save') => act(async () => { controller()[name]!() })
    const shown = () => engine.items.map(item => (item as unknown as { component: SsisDataFlowComponentDto }).component)
    const rename = async (from: string, to: string) => {
      await act(async () => { engine.options.dataFlow!.onDoubleClickComponent(shown().find(item => item.name === from)!.id) })
      const field = await vi.waitFor(() => document.querySelector<HTMLInputElement>('.ssis-editor-modal input[aria-label="Name"]') ?? expect.fail('No editor.'))
      await act(async () => {
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, to)
        field.dispatchEvent(new Event('input', { bubbles: true }))
        field.blur()
      })
      await press('Apply Changes')
    }
    await rename('Email', 'Clean')
    await step('save')
    await step('undo')
    expect(shown().map(item => item.name)).toEqual(['Email', 'Load'])
    await step('save')
    expect(code()).toEqual([['Email', 'code of Email'], ['Load', 'code of Load']])
    await step('redo')
    await step('save')
    expect(code()).toEqual([['Clean', 'code of Email'], ['Load', 'code of Load']])

    // So it does for two that swapped their names.
    await rename('Load', 'Free')
    await rename('Clean', 'Load')
    await rename('Free', 'Clean')
    await step('save')
    expect(code()).toEqual([['Load', 'code of Email'], ['Clean', 'code of Load']])
    for (let press = 0; press < 3; press++) await step('undo')
    await step('save')
    expect(code()).toEqual([['Clean', 'code of Email'], ['Load', 'code of Load']])

    // Also when the undo comes before the save has answered.
    let release = () => {}
    answer = new Promise(resolve => { release = resolve })
    await rename('Clean', 'Late')
    await step('save')
    await step('undo')
    await act(async () => { release() })
    await step('save')
    expect(code()).toEqual([['Clean', 'code of Email'], ['Load', 'code of Load']])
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

  it('shows a divider after the surface tabs only with the Undo group', async () => {
    const { host } = await mountDesigner('Control Flow', { ...nightly, executables: [...nightly.executables, loadTask] }, 3)
    const tabs = () => host.querySelector<HTMLElement>('[role="tablist"][aria-label="Package design surfaces"]')!
    for (const surface of ['Data Flow', 'Event Handlers', 'Control Flow']) {
      await act(async () => { [...tabs().querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent!.includes(surface))!.click() })
      const divider = tabs().nextElementSibling
      expect(divider?.classList.contains('ssis-bar-sep'), surface).toBe(surface !== 'Data Flow')
      if (surface !== 'Data Flow') expect(divider?.nextElementSibling?.getAttribute('aria-label')).toBe('Undo')
    }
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
    // The keys go on from that container, which is between the two tasks.
    for (const [step, beside] of [[1, 'b'], [-1, 'a']] as const) {
      pick(executable('c'))
      act(() => getSsisCanvasController()!.selectBeside!(step))
      expect(selection()).toEqual([[beside], []])
    }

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

  it.each(['Control Flow', 'Data Flow'] as const)('restores the visible %s selection only when its document becomes current', async designer => {
    const { properties, engine, changeView } = await mountDesigner(designer)
    const other = { kind: 'package', packageId: 'other', packageName: 'Other' } as const
    changeView({ currentDocument: false })
    act(() => properties.select(other))
    await act(async () => {
      if (engine.options.dataFlow) engine.options.dataFlow.onSelectComponents(new Set(['a']))
      else engine.options.onSelectNodes(new Set(['a']))
    })
    expect(properties.target).toEqual(other)
    changeView({ currentDocument: true })
    expect(properties.target).toMatchObject(designer === 'Data Flow'
      ? { packageId, kind: 'dfComponent', componentId: 'a' }
      : { packageId, kind: 'executable', executableId: 'a' })
    changeView({ currentDocument: false })
    act(() => { properties.select(other); properties.setPinned(true) })
    changeView({ currentDocument: true })
    expect(properties.target).toEqual(other)
  })

  it('publishes the task or package when an activated Data Flow has no single component', async () => {
    const { properties, engine, changeView } = await mountDesigner('Data Flow')
    const other = { kind: 'package', packageId: 'other', packageName: 'Other' } as const
    changeView({ currentDocument: false })
    act(() => properties.select(other))
    await act(async () => { engine.options.dataFlow!.onSelectComponents(new Set(['a', 'b'])) })
    changeView({ currentDocument: true })
    expect(properties.target).toMatchObject({ kind: 'executable', packageId, executableId: flowId })
    changeView({ currentDocument: false, dataFlowTasks: [], activeTaskId: null })
    act(() => properties.select(other))
    changeView({ currentDocument: true })
    expect(properties.target).toMatchObject({ kind: 'package', packageId })
  })

  it('offers only the inspected package and shared project connections when names match', async () => {
    const same = { ...connections[0], name: 'C1', projectId: packageId }
    const { host } = await mountDesigner('Control Flow', nightly, 2, {
      pane: true,
      snapshot: { connectionsByProject: { [packageId]: [
        { ...same, id: 'wrong', packageId: 'other' },
        { ...same, id: 'mine', packageId },
        { ...same, id: 'shared', scope: 'project', packageId: undefined }
      ] } }
    })
    const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Inspected SSIS Object"]')!
    expect([...picker.options].filter(o => o.textContent?.includes('C1')).map(o => o.value))
      .toEqual([`conn:${packageId}:mine`, `conn:${packageId}:shared`])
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
    // UI-560 (#1788 Option A): Entering Data Flow does not auto-open Column Lineage over Properties.
    expect(shownFor).toEqual([])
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

describe('a package that is read again after it changed on disk', () => {
  // The fake canvas shows 320 by 240 from the origin.
  const at = (y: number): SsisPackageGraphDto['layout'] => ({ ...nightly.layout, controlFlow: { nodes: { 'Package\\Child': saved(60, y), 'Package\\Prepare': saved(60, y + 140) }, annotations: [] } })
  const link = { id: 'link', refId: 'Package.PrecedenceConstraints[Link]', objectName: 'Link', fromRefId: 'Package\\Child', toRefId: 'Package\\Prepare', value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false }
  const linked = { ...nightly, precedenceConstraints: [link] } as unknown as SsisPackageGraphDto
  const reload = { packageReloadSeqByPackage: { [packageId]: 1 } }
  const thePackage: SsisPropertyTarget = { kind: 'package', packageId, packageName: 'Nightly' }

  it('fits its Control Flow only when nothing of it is in view', async () => {
    let graph = linked
    const { engine, changeStudio } = await mountDesigner('Control Flow', linked, 2, { studio: { loadPackageGraph: async () => graph } })
    const fits = engine.fits
    graph = { ...nightly, layout: at(100) }
    await act(async () => { changeStudio(reload) })
    expect(engine.items[0]!.y).toBe(100)
    expect(engine.fits).toBe(fits)
    graph = { ...nightly, layout: at(2_000) }
    await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 2 } }) })
    expect(engine.items[0]!.y).toBe(2_000)
    expect(engine.fits).toBe(fits + 1)
  })

  it.each([['', false], [' even when it is pinned', true]])('shows the package in Properties once the selected item is gone%s', async (_name, pinned) => {
    let graph = linked
    const { engine, properties, changeStudio } = await mountDesigner('Control Flow', linked, 2, { studio: { loadPackageGraph: async () => graph } })
    await act(async () => { engine.options.onSelectConstraint('link') })
    expect(properties.target).toMatchObject({ kind: 'constraint', constraintId: 'link' })
    properties.setPinned(pinned)
    await act(async () => { changeStudio(reload) })
    expect(properties.target).toMatchObject({ kind: 'constraint', constraintId: 'link' })
    expect(properties.pinned).toBe(pinned)
    graph = nightly
    await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 2 } }) })
    expect(properties.target).toEqual(thePackage)
    expect(properties.pinned).toBe(false)
  })

  it('selects what is chosen in Properties after the reload, in view, and steps on from there', async () => {
    const wide = { ...nightly, layout: { ...nightly.layout, controlFlow: { nodes: { 'Package\\Child': saved(60, 80), 'Package\\Prepare': saved(1_400, 900) }, annotations: [] } } }
    const { engine, host, properties, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { studio: { loadPackageGraph: async () => wide } })
    await act(async () => { changeStudio(reload) })
    engine.cameras.length = 0
    act(() => properties.pick({ kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' }))
    expect([[...engine.selected], engine.cameras.length]).toEqual([['b'], 1])
    // The focus stays where the choice was made, and the canvas goes on from it.
    expect(host.contains(document.activeElement)).toBe(false)
    act(() => getSsisCanvasController()!.selectBeside!(-1))
    expect([...engine.selected]).toEqual(['a'])
    expect(properties.target).toMatchObject({ kind: 'executable', executableId: 'a' })
  })

  it.each([['task', 'Control Flow'], ['Data Flow component', 'Data Flow']] as const)('shows the %s chosen in Properties while the reload had failed after Retry', async (_name, designer) => {
    const file = { broken: false }
    const read = async <T>(value: T): Promise<T> => { if (file.broken) throw new Error('The package is not valid XML.'); return value }
    const { engine, host, properties, changeStudio, press } = await mountDesigner(designer, nightly, 2, { studio: {
      loadPackageGraph: () => read({ ...nightly, layout: { ...nightly.layout, controlFlow: { nodes: { 'Package\\Child': saved(60, 80), 'Package\\Prepare': saved(1_400, 900) }, annotations: [] } } }),
      loadDataFlow: () => read({ ...flow, taskLayout: { nodes: { [`${flowRef}\\a`]: saved(60, 80), [`${flowRef}\\b`]: saved(1_400, 900) }, annotations: [], viewport: { x: 0, y: 0, zoom: 1 } } })
    } })
    await act(async () => { if (engine.options.dataFlow) engine.options.dataFlow.onSelectComponents(new Set(['a'])); else engine.options.onSelectNodes(new Set(['a'])) })
    file.broken = true
    await act(async () => { changeStudio(reload) })
    expect(host.textContent).toContain('The package is not valid XML.')
    const chosen: SsisPropertyTarget = designer === 'Data Flow' ? { kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' } : { kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' }
    act(() => properties.pick(chosen))
    file.broken = false
    for (const { cameras } of engines) cameras.length = 0
    await press('Retry')
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).not.toContain('The package is not valid XML.') })
    const shown = engines.findLast(item => item.items.some(({ id }) => id === 'b'))!
    expect([...shown.selected]).toEqual(['b'])
    const camera = shown.cameras.at(-1)!, item = shown.items.find(({ id }) => id === 'b')!
    expect(item.x + camera.x >= 0 && item.x + item.width + camera.x <= 320 && item.y + camera.y >= 0 && item.y + item.height + camera.y <= 240).toBe(true)
    expect(properties.target).toMatchObject(designer === 'Data Flow' ? { kind: 'dfComponent', componentId: 'b' } : { kind: 'executable', executableId: 'b' })
  })

  it('shows a Data Flow canvas with its diagram, not with the empty drawing before it is read', async () => {
    let read = (_flow: typeof flow) => {}
    const waiting = new Promise<typeof flow>(resolve => { read = resolve })
    const { host, engine } = await mountDesigner('Data Flow', nightly, 0, { studio: { loadDataFlow: () => waiting } })
    const undrawn = () => host.querySelector('.ssis-canvas-shell')!.hasAttribute('data-undrawn')
    act(() => engine.options.onDrawn!())
    expect(undrawn()).toBe(true)
    await act(async () => { read(flow) })
    expect(undrawn()).toBe(true)
    act(() => engine.options.onDrawn!())
    expect(undrawn()).toBe(false)
  })

  it('shows a Data Flow again at once when the user goes back to it while another one is still being read', async () => {
    const other = task('other', 'Other', 'DataFlow')
    const { host, engine, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: ({ taskId }: { taskId: string }) => taskId === 'other' ? new Promise(() => {}) : Promise.resolve(flow) }, view: { dataFlowTasks: [loadTask, other] } })
    const undrawn = () => host.querySelector('.ssis-canvas-shell')!.hasAttribute('data-undrawn')
    act(() => engine.options.onDrawn!())
    expect(undrawn()).toBe(false)
    await act(async () => { changeView({ activeTaskId: 'other' }) })
    expect(undrawn()).toBe(true)
    const { redraws } = engine
    await act(async () => { changeView({ activeTaskId: flowId }) })
    // The diagram did not change, so the canvas has to be asked for the drawing.
    expect(engine.redraws).toBeGreaterThan(redraws)
    act(() => engine.options.onDrawn!())
    expect(undrawn()).toBe(false)
  })

  const theProject: SsisPropertyTarget = { kind: 'project', projectId: 'project', projectName: 'Nightly' }
  // Only the package stands for the empty canvas of the Control Flow; the others leave the selection as it is.
  it.each([
    ['package', 'task', 'Control Flow', thePackage, []], ['project', 'task', 'Control Flow', theProject, ['b']],
    ['package', 'component', 'Data Flow', thePackage, ['b']], ['project', 'component', 'Data Flow', theProject, ['b']]
  ] as const)('leaves the canvas where it was after Retry when the %s was chosen in Properties after a %s', async (_later, _earlier, designer, later, selected) => {
    const file = { broken: false }
    const read = async <T>(value: T): Promise<T> => { if (file.broken) throw new Error('The package is not valid XML.'); return value }
    const { engine, host, properties, changeStudio, press } = await mountDesigner(designer, nightly, 2, { studio: {
      loadPackageGraph: () => read({ ...nightly, layout: { ...nightly.layout, controlFlow: { nodes: { 'Package\\Child': saved(60, 80), 'Package\\Prepare': saved(1_400, 900) }, annotations: [] } } }),
      loadDataFlow: () => read({ ...flow, taskLayout: { nodes: { [`${flowRef}\\a`]: saved(60, 80), [`${flowRef}\\b`]: saved(1_400, 900) }, annotations: [], viewport: { x: 0, y: 0, zoom: 1 } } })
    } })
    await act(async () => { if (engine.options.dataFlow) engine.options.dataFlow.onSelectComponents(new Set(['a'])); else engine.options.onSelectNodes(new Set(['a'])) })
    file.broken = true
    await act(async () => { changeStudio(reload) })
    act(() => properties.pick(designer === 'Data Flow' ? { kind: 'dfComponent', packageId, taskId: flowId, componentId: 'b', componentName: 'b' } : { kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' }))
    act(() => properties.pick(later))
    file.broken = false
    for (const { cameras } of engines) cameras.length = 0
    await press('Retry')
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).not.toContain('The package is not valid XML.') })
    const shown = engines.findLast(item => item.items.some(({ id }) => id === 'b'))!
    expect([[...shown.selected], shown.cameras.filter(({ x, y }) => x < -320 || y < -240)]).toEqual([selected, []])
    expect(properties.target).toEqual(later)
  })

  it('leaves the package chosen in Properties there when its Data Flow is read again, until something is selected', async () => {
    const { engine, properties, changeStudio } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: async () => ({ ...flow }) } })
    const select = (id: string) => act(async () => { engine.options.dataFlow!.onSelectComponents(new Set([id])) })
    await select('a')
    act(() => properties.pick(thePackage))
    await act(async () => { changeStudio(reload) })
    expect([...engine.selected]).toEqual(['a'])
    expect(properties.target).toEqual(thePackage)
    await select('b')
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: 'b' })
  })

  it.each([['without', false], ['with', true]])('leaves the package chosen in Properties there when Retry brings the open Data Flow back, %s a session store', async (_name, stored) => {
    const graph = { ...nightly, executables: [...nightly.executables, loadTask] } as unknown as SsisPackageGraphDto, file = { broken: false }
    const read = async <T>(value: T): Promise<T> => { if (file.broken) throw new Error('The package is not valid XML.'); return value }
    const sessions = stored ? sessionStore() : undefined
    const { host, properties, changeStudio, press } = await mountDesigner('Control Flow', graph, 3, { studio: { loadPackageGraph: () => read(graph), loadDataFlow: () => read(flow) }, ...(sessions ? { sessions } : {}) })
    const open = (name: string) => act(async () => { [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => (tab.getAttribute('aria-label') ?? tab.textContent ?? '').startsWith(name))!.click() })
    const flowEngine = (after = 0) => vi.waitFor(async () => { await act(async () => {}); return engines.slice(after).findLast(item => item.options.dataFlow && item.items.length === 2) ?? expect.fail('The Data Flow is not shown.') })
    await open('Data Flow')
    const before = await flowEngine()
    await act(async () => { before.options.dataFlow!.onSelectComponents(new Set(['a'])) })
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: 'a' })
    file.broken = true
    await act(async () => { sessions?.discardEdits(packageId); changeStudio(reload) })
    expect(host.textContent).toContain('The package is not valid XML.')
    act(() => properties.pick(thePackage))
    file.broken = false
    const mounted = engines.length
    await press('Retry')
    const shown = await flowEngine(mounted)
    if (stored) expect([...shown.selected]).toEqual(['a'])
    expect(properties.target).toEqual(thePackage)
    // Entering the Data Flow is a choice of its own.
    await open('Control Flow')
    await open('Data Flow')
    expect(properties.target).toMatchObject(stored ? { kind: 'dfComponent', componentId: 'a' } : { kind: 'executable', executableId: flowId })
  })

  it('shows another Data Flow in Properties from the moment it opens, and not over what is chosen while it is read', async () => {
    const otherId = '{55555555-5555-4555-8555-555555555555}', other = { ...task(otherId, 'Clean', 'DataFlow'), hasDataFlow: true }
    let finish = () => {}
    const loadDataFlow = ({ taskId }: { taskId: string }) => taskId === flowId ? Promise.resolve(flow)
      : new Promise(resolve => { finish = () => resolve({ ...flow, taskId: otherId, taskRefId: other.refId, taskName: 'Clean' }) })
    const { engine, properties, changeView } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow }, view: { dataFlowTasks: [loadTask, other] } })
    await act(async () => { engine.options.dataFlow!.onSelectComponents(new Set(['a'])) })
    await act(async () => { changeView({ activeTaskId: otherId }) })
    expect(properties.target).toMatchObject({ kind: 'executable', executableId: otherId })
    act(() => properties.pick(thePackage))
    await act(async () => { finish() })
    expect(properties.target).toEqual(thePackage)
    // Back in the one read before, its selection counts again.
    await act(async () => { changeView({ activeTaskId: flowId }) })
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: 'a' })
  })

  it('keeps the tasks still in it selected and drops the others', async () => {
    let graph = nightly
    const { engine, changeStudio } = await mountDesigner('Control Flow', nightly, 2, { studio: { loadPackageGraph: async () => graph } })
    await act(async () => { engine.options.onSelectNodes(new Set(['a', 'b'])) })
    graph = { ...nightly, executables: [nightly.executables[1]!] }
    await act(async () => { changeStudio(reload) })
    expect([...engine.selected]).toEqual(['b'])
  })

  it('keeps the place and the selection of its Data Flow, and fits that too once nothing is in view', async () => {
    let loaded = flow
    const { engine, properties, changeStudio } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow: async () => loaded } })
    await act(async () => { engine.options.dataFlow!.onSelectComponents(new Set(['a'])) })
    const fits = engine.fits
    loaded = { ...flow }
    await act(async () => { changeStudio(reload) })
    expect(engine.fits).toBe(fits)
    expect([...engine.selected]).toEqual(['a'])
    properties.setPinned(true)
    loaded = { ...flow, components: [flow.components[1]!], taskLayout: { nodes: { [`${flowRef}\\b`]: saved(60, 2_000) }, annotations: [] } }
    await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 2 } }) })
    expect(engine.items.map(item => item.id)).toEqual(['b'])
    expect(engine.fits).toBe(fits + 1)
    expect([...engine.selected]).toEqual([])
    expect(properties.target).not.toMatchObject({ kind: 'dfComponent' })
    expect(properties.pinned).toBe(false)
  })

  describe.each(designers)('in the $designer designer', ({ designer }) => {
    /** Reads what `answer` gives, which can be far below what the canvas shows, or fail. */
    const mountReading = () => {
      const answer = { y: 80, broken: false }
      const read = async <T>(value: T): Promise<T> => { if (answer.broken) throw new Error('The package is not valid XML.'); return value }
      const studio = {
        loadPackageGraph: () => read({ ...nightly, layout: at(answer.y) }),
        loadDataFlow: () => read({ ...flow, taskLayout: { nodes: { [`${flowRef}\\a`]: saved(60, answer.y), [`${flowRef}\\b`]: saved(60, answer.y + 180) }, annotations: [], viewport: { x: 0, y: 0, zoom: 1 } } })
      }
      return { answer, mounted: mountDesigner(designer, nightly, 2, { studio }) }
    }
    const select = (engine: FakeEngine, id: string) => act(async () => { if (engine.options.dataFlow) engine.options.dataFlow.onSelectComponents(new Set([id])); else engine.options.onSelectNodes(new Set([id])) })

    it.each([['nothing', 2_000, 1], ['something', 100, 0]])('fits a canvas that is laid out only after the reload when %s would be in view', async (_what, y, fits) => {
      layout.held = true
      const { answer, mounted } = mountReading(), { engine, changeStudio } = await mounted
      answer.y = y
      await act(async () => { changeStudio(reload) })
      expect([engine.items[0]!.y, engine.fits]).toEqual([y, 0])
      await release()
      expect(engine.fits).toBe(fits)
      // Once: the user may leave the diagram out of view on purpose.
      await select(engine, 'a')
      expect(engine.fits).toBe(fits)
    })

    it.each([['nothing', 2_000, 1], ['something', 100, 0]])('fits the canvas after Retry when %s would be in view', async (_what, y, fits) => {
      const { answer, mounted } = mountReading(), { engine, host, changeStudio, press } = await mounted
      answer.broken = true
      await act(async () => { changeStudio(reload) })
      expect(host.textContent).toContain('The package is not valid XML.')
      Object.assign(answer, { broken: false, y })
      const before = engine.fits
      await press('Retry')
      const shown = await vi.waitFor(async () => { await act(async () => {}); const last = engines.findLast(item => item.items[0]?.y === y); return last ?? expect.fail('The canvas does not show the package.') })
      expect(shown.fits - (shown === engine ? before : 0)).toBe(fits)
    })
  })

  // Without a store the tab keeps its own model; with one, the session still holds the earlier version when the read fails.
  it.each([['without', false], ['with', true]])('leaves the pinned item that is gone after a failed reload and Retry, %s a session store', async (_name, stored) => {
    let graph: SsisPackageGraphDto | undefined = linked
    const loadPackageGraph = async () => graph ?? Promise.reject(new Error('The package is not valid XML.'))
    const { engine, host, properties, changeStudio, press } = await mountDesigner('Control Flow', linked, 2, { studio: { loadPackageGraph }, ...(stored ? { sessions: sessionStore() } : {}) })
    await act(async () => { engine.options.onSelectConstraint('link') })
    properties.setPinned(true)
    graph = undefined
    await act(async () => { changeStudio(reload) })
    expect(host.textContent).toContain('The package is not valid XML.')
    graph = nightly
    await press('Retry')
    expect(host.textContent).not.toContain('The package is not valid XML.')
    expect(properties.target).toEqual(thePackage)
    expect(properties.pinned).toBe(false)
  })

  it('leaves the pinned Data Flow component that is gone after Retry', async () => {
    let loaded: typeof flow | undefined = flow
    const loadDataFlow = async () => loaded ?? Promise.reject(new Error('The package is not valid XML.'))
    const { engine, host, properties, changeStudio, press } = await mountDesigner('Data Flow', nightly, 2, { studio: { loadDataFlow } })
    await act(async () => { engine.options.dataFlow!.onSelectComponents(new Set(['a'])) })
    properties.setPinned(true)
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: 'a' })
    loaded = undefined
    await act(async () => { changeStudio(reload) })
    expect(host.textContent).toContain('The package is not valid XML.')
    loaded = { ...flow, components: [flow.components[1]!], paths: [] }
    await press('Retry')
    // With nothing selected the Data Flow shows its task there.
    expect(properties.target).toMatchObject({ kind: 'executable', executableId: flowId })
    expect(properties.pinned).toBe(false)
  })

  it.each([['without', false], ['with', true]])('keeps the open Data Flow, its place and the selection after a failed reload and Retry, %s a session store', async (_name, stored) => {
    const secondId = '{55555555-5555-4555-8555-555555555555}', second = { ...task(secondId, 'Clean', 'DataFlow'), hasDataFlow: true }
    const graph = { ...nightly, executables: [...nightly.executables, loadTask, second] } as unknown as SsisPackageGraphDto
    const inSecond = (ids: readonly string[]) => ({
      ...flow, taskId: secondId, taskRefId: second.refId, taskName: 'Clean', components: ids.map(id => component(id, 'Sort')),
      taskLayout: { nodes: Object.fromEntries(ids.map((id, index) => [`${flowRef}\\${id}`, saved(60, 80 + index * 180)])), annotations: [], viewport: { x: 0, y: 0, zoom: 1 } }
    })
    const file = { broken: false, ids: ['a', 'b', 'c'] }
    const read = async <T>(value: T): Promise<T> => { if (file.broken) throw new Error('The package is not valid XML.'); return value }
    const loadDataFlow = vi.fn(({ taskId }: { taskId: string }) => read(taskId === secondId ? inSecond(file.ids) : flow))
    const sessions = stored ? sessionStore() : undefined
    const { engine, host, properties, changeStudio, press } = await mountDesigner('Control Flow', graph, 4, { studio: { loadPackageGraph: () => read(graph), loadDataFlow }, ...(sessions ? { sessions } : {}) })
    await act(async () => { engine.options.onSelectNodes(new Set(['a'])) })
    await act(async () => { [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => /^Data Flow/.test(tab.getAttribute('aria-label') ?? tab.textContent ?? ''))!.click() })
    const picker = () => [...host.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === secondId))!
    await act(async () => { picker().value = secondId; picker().dispatchEvent(new Event('change', { bubbles: true })) })
    const flowEngine = () => vi.waitFor(async () => { await act(async () => {}); return engines.findLast(item => item.options.dataFlow && item.items.some(({ id }) => id === file.ids[0])) ?? expect.fail('The second Data Flow is not shown.') })
    const place = { x: -40, y: -30, scale: 1 }, before = await flowEngine()
    await act(async () => { before.options.dataFlow!.onSelectComponents(new Set(['b', 'c'])); before.options.onCameraChanged?.(place, 320, 240, true) })
    properties.select({ kind: 'dfComponent', packageId, packageName: 'Nightly', taskId: secondId, componentId: 'a', componentName: 'a' } as never)
    properties.setPinned(true)

    file.broken = true
    await act(async () => { sessions?.discardEdits(packageId); changeStudio(reload) })
    expect(host.textContent).toContain('The package is not valid XML.')
    Object.assign(file, { broken: false, ids: ['b', 'd'] })
    loadDataFlow.mockClear()
    await press('Retry')
    const shown = await flowEngine()
    expect(picker().value).toBe(secondId)
    expect(loadDataFlow.mock.calls.map(([input]) => input.taskId)).toEqual([secondId])
    expect(properties.target).not.toMatchObject({ componentId: 'a' })
    expect(properties.pinned).toBe(false)
    // Without a store the Data Flow's own state goes with it while the page shows the error.
    if (sessions) {
      expect([...shown.selected]).toEqual(['b'])
      expect(shown.cameras.at(-1) ?? shown.options.camera).toEqual(place)
      expect([...sessions.get(packageId)!.selectedNodes]).toEqual(['a'])
    }
    expect(engines.findLast(item => !item.options.dataFlow && item.items.length === 4)).toBeDefined()
  })

  it.each([['without', false], ['with', true]])('keeps the selected tasks still in it after a failed reload and Retry, %s a session store', async (_name, stored) => {
    let graph: SsisPackageGraphDto | undefined = nightly
    const loadPackageGraph = async () => graph ?? Promise.reject(new Error('The package is not valid XML.'))
    const sessions = stored ? sessionStore() : undefined
    const { engine, changeStudio, press } = await mountDesigner('Control Flow', nightly, 2, { studio: { loadPackageGraph }, ...(sessions ? { sessions } : {}) })
    await act(async () => { engine.options.onSelectNodes(new Set(['a', 'b'])) })
    graph = undefined
    await act(async () => { sessions?.discardEdits(packageId); changeStudio(reload) })
    graph = { ...nightly, executables: [nightly.executables[1]!] }
    await press('Retry')
    const shown = await vi.waitFor(async () => { await act(async () => {}); const last = engines.at(-1)!; return last.items.length === 1 ? last : expect.fail('The canvas does not show the package.') })
    expect([...shown.selected]).toEqual(['b'])
  })

  it.each([['Control Flow', 0], ['Data Flow', 1]] as const)('reads a package that was reloaded earlier only once when its %s opens', async (designer, flows) => {
    const loadPackageGraph = vi.fn(async () => nightly), loadDataFlow = vi.fn(async () => flow), sessions = sessionStore()
    await mountDesigner(designer, nightly, 2, { snapshot: reload, studio: { loadPackageGraph, loadDataFlow }, sessions, view: { sessionStore: sessions } })
    expect([loadPackageGraph.mock.calls.length, loadDataFlow.mock.calls.length]).toEqual([1 - flows, flows])
  })
})

describe('a Data Flow component that a save gives another id', () => {
  const ref = (name: string) => `${flowRef}\\${name}`
  const thePackage: SsisPropertyTarget = { kind: 'package', packageId, packageName: 'Nightly' }
  /** Like the backend: the id is the RefId a component was saved with. The save waits for `answer`. */
  const open = async (durable: boolean, columnsOnceSaved = 0) => {
    let answer!: () => void, properties: SsisPropertiesStore | undefined
    const answered = new Promise<void>(resolve => { answer = resolve })
    const dataFlow = (names: readonly string[], descriptions: readonly (string | undefined)[] = []) => ({
      ...flow, taskLayout: { nodes: columnsOnceSaved ? { [ref('a')]: saved(60, 80), [ref('b')]: saved(60, 190) } : {}, annotations: [] }, components: names.map((name, index) => ({ ...component(name, 'Sort'), id: ref(name), refId: ref(name), ...(descriptions[index] ? { description: descriptions[index] } : {}) }))
    })
    const saveDataFlow = vi.fn(async ({ components }: { components: readonly { readonly name: string; readonly description?: string }[] }) => {
      await answered
      const saved = dataFlow(components.map(item => item.name), components.map(item => item.description)), [first, ...others] = saved.components
      const columns = Array.from({ length: columnsOnceSaved }, (_, index) => ({
        lineageId: `C${index}`, name: `C${index}`, formattedType: 'i4', componentId: first!.id, componentName: first!.name, originComponentId: first!.id, originComponentName: first!.name, isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
      }))
      return { dataFlow: { ...saved, components: [{ ...first!, columns }, ...others] } }
    })
    const sessions = sessionStore({ saveDataFlow, componentIdsMoved: (id: string, { taskId, rekey }: { taskId: string; rekey: (id: string) => string }) => properties!.followComponentIds(id, taskId, rekey) })
    const view = await mountDesigner('Data Flow', nightly, 2, { pane: true, studio: { loadDataFlow: async () => dataFlow(['a', 'b']), saveDataFlow }, ...(durable ? { sessions } : {}) })
    properties = view.properties
    const canvas = getSsisCanvasController(view.host.querySelector('[data-ssis-controller-id]')!.getAttribute('data-ssis-controller-id')!)!
    const field = (label: string) => view.host.querySelector<HTMLInputElement>(`.ssis-properties-pane .ssis-props-val :is(input, textarea)[aria-label="${label}"]`)!
    const type = (label: string, text: string) => act(async () => {
      const input = field(label)
      input.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const enter = async (label: string, text: string) => { await type(label, text); await act(async () => { field(label).blur(); field(label).focus() }) }
    await act(async () => { view.engine.options.dataFlow!.onSelectComponents(new Set([ref('a')])) })
    const save = async () => {
      await act(async () => { canvas.save!() })
      expect(saveDataFlow).toHaveBeenCalledTimes(1)
    }
    return { ...view, canvas, field, type, enter, save, answer: () => act(async () => { answer() }) }
  }
  const hud = (host: HTMLElement) => host.querySelector('.ssis-canvas-hud-top')?.textContent

  it.each([['its own', false, false], ['its own', false, true], ['the durable', true, false], ['the durable', true, true]])('stays selected, with what is being typed in Properties, with %s session (session store: %s, changed during the save: %s)', async (_name, durable, edited) => {
    const { host, properties, field, enter, type, save, answer } = await open(durable)
    await enter('Name', 'R1')
    await save()
    if (edited) await enter('Description', 'while saving')
    await type('Description', 'half typed')
    const input = field('Description')
    await answer()
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: ref('R1') })
    expect(field('Description')).toBe(input)
    expect(input.value).toBe('half typed')
    expect(document.activeElement).toBe(input)
    expect(hud(host)).toContain('R1')
    // What is typed goes to the component, and the next one shown does not get it.
    await act(async () => { input.blur() })
    expect(properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.describe(properties.target!)!.find(item => item.label === 'Description')!.value).toBe('half typed')
  })

  it.each([['its own', false], ['the durable', true]])('stays selected when the save also makes its card taller, with %s session', async (_name, durable) => {
    const { host, engine, properties, enter, save, answer, at } = await open(durable, 6)
    await enter('Name', 'R1')
    const stood = at(ref('b')), was = engine.items[0]!
    await save()
    await answer()
    expect(engine.items[0]!.height).toBeGreaterThan(was.height)
    expect(at(ref('b'))).toEqual(stood)
    expect(at(ref('R1'))).not.toEqual({ x: was.x, y: was.y })
    expect(properties.target).toMatchObject({ kind: 'dfComponent', componentId: ref('R1') })
    expect(hud(host)).toContain('R1')
  })

  it.each([['its own', false], ['the durable', true]])('stays pinned, and leaves the package chosen in Properties there, with %s session', async (_name, durable) => {
    const { host, properties, enter, save, answer } = await open(durable)
    await enter('Name', 'R1')
    await save()
    act(() => { properties.pick(thePackage) })
    await answer()
    expect(properties.target).toEqual(thePackage)
    expect(hud(host)).toContain('R1')

    const pinned = await open(durable)
    await pinned.enter('Name', 'R1')
    act(() => { pinned.properties.setPinned(true) })
    await pinned.save()
    await act(async () => { pinned.engine.options.dataFlow!.onSelectComponents(new Set([ref('b')])) })
    await pinned.answer()
    expect([pinned.properties.pinned, pinned.properties.target]).toMatchObject([true, { componentId: ref('R1') }])
    expect(pinned.field('Name').value).toBe('R1')
    expect(hud(pinned.host)).toContain('b')
  })

  it.each([['its own', false], ['the durable', true]])('keeps the name being typed on the canvas, with %s session', async (_name, durable) => {
    const { host, canvas, engine, enter, save, answer } = await open(durable)
    await enter('Name', 'R1')
    await save()
    await act(async () => { canvas.renameSelected!() })
    const input = host.querySelector<HTMLInputElement>('.canvas-inline-rename-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'R2')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await answer()
    expect(host.querySelector('.canvas-inline-rename-input')).toBe(input)
    expect(input.value).toBe('R2')
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(engine.items.map(item => (item as unknown as { component: SsisDataFlowComponentDto }).component.name)).toEqual(['R2', 'b'])
  })
})

describe('an open editor with changes', () => {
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
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve }), guard = asking()
    const savePackageGraph = vi.fn(async (input: { readonly executables: readonly SsisExecutableDto[] }) => {
      await pending
      return { ...nightly, executables: input.executables }
    })
    const { host, properties } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, savePackageGraph } })
    const save = () => host.querySelector<HTMLButtonElement>('button[title^="Save logical changes"]')!
    const isDirty = () => properties.liveSource(liveSourceKeyForPackage(packageId))!.isDirty()
    const primary = () => [...host.querySelectorAll('.ssis-designer-bar button.primary, .ssis-run-package.primary')].map(button => button.textContent).sort()
    expect(save().title).toContain('all changed Data Flows')
    expect(primary()).toEqual(['Run Package'])
    await edit(host, 'b')
    expect(save().disabled).toBe(true)
    expect(isDirty()).toBe(false)
    await type('Prepare Again')
    expect(save().disabled).toBe(false)
    expect(primary()).toEqual(['Run Package', 'Save'])
    expect(host.querySelector('.ssis-designer-bar .ssis-pill.neutral')?.textContent).toBe('Unsaved .dtsx')
    expect(isDirty()).toBe(true)
    await act(async () => { save().click() })
    expect([save().disabled, save().textContent, save().classList.contains('primary')]).toEqual([true, 'Saving…', true])
    expect(host.querySelector('.ssis-designer-bar .ssis-pill.neutral')?.textContent).toBe('Unsaved .dtsx')
    await act(async () => finish())
    expect(guard.asked).toEqual([])
    expect(savePackageGraph.mock.calls[0]![0].executables.map(item => item.objectName)).toEqual(['Child', 'Prepare Again'])
    expect(editors()).toEqual([])
    expect(save().disabled).toBe(true)
    expect(primary()).toEqual(['Run Package'])
  })

  it.each([
    ['Validate', 'validatePackage', 'validate'],
    ['Run Package', 'startLocalExecution', 'run']
  ])('requires approval to save dirty script editors before %s', async (button, method, action) => {
    const confirmScriptSaves = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const start = vi.fn(async () => ({ supported: true, runId: 'run-1' }))
    const { press } = await mountDesigner('Control Flow', nightly, 2, {
      snapshot: { dirtyDocuments: [{ id: 'ssis-script:sess:ScriptMain.cs', name: 'ScriptMain.cs' }] },
      studio: { confirmScriptSaves, [method]: start }
    })
    await press(button)
    expect(confirmScriptSaves).toHaveBeenCalledWith(packageId, action, expect.any(Function))
    expect(start).not.toHaveBeenCalled()
    await press(button)
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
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

  it('names the untrusted folder in the metadata refresh drawer', async () => {
    const { host, press } = await mountDesigner('Data Flow', nightly, 2, {
      snapshot: { workspace: { kind: 'standalone', name: 'Nightly.dtsx', folderLabel: 'alpha', displayLocation: 'Nightly.dtsx', trusted: false, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } } }
    })
    await press('Refresh Metadata')
    expect(host.querySelector('.ssis-df-refresh-drawer .ssis-trust-banner-copy > span')?.textContent).toMatch(/^"Nightly\.dtsx \(alpha\)" is untrusted\. Metadata Refresh never auto-runs/)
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
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"][aria-label="More Actions"]')!.click() })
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
      openScript, bind: guard.bind, studio: { ...guard.studio, savePackageGraph: savedPackage(), loadDataFlow: async () => scriptFlow, saveDataFlow: async (input: { readonly components: readonly { readonly id: string; readonly name: string }[] }) => ({ dataFlow: { ...scriptFlow, components: scriptFlow.components.map((item, index) => ({ ...item, name: input.components[index]!.name })) } }), ensureScriptExternalized }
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
    await vi.waitFor(() => expect(openScript).toHaveBeenCalledWith(expect.objectContaining({ scriptName: 'Print Twice' })))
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
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '@[User::Rows] > 0', logicalAnd: true, disabled: false }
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
    expect([save().disabled, save().dataset.controlVariant]).toEqual([true, 'secondary'])
    expect(save().title).not.toContain('Ctrl+S')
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
    expect([save().dataset.controlVariant, save().classList.contains('primary')]).toEqual(['secondary', false])
    expect(host.querySelector('.ssis-clean-git-status .ssis-pill.neutral')?.textContent).toBe('Unsaved Data Flow')
    await act(async () => { save().click() })
    await vi.waitFor(() => expect(guard.ids()).toEqual([`df:${packageId}:C`]))
    expect(saveDataFlow.mock.calls.map(([input]) => [input.taskId, input.components[0]!.name])).toEqual([['A', 'Changed in A'], ['B', 'B-a']])
    expect(editors()).toEqual([])
  })

  it('keeps the traced column of the Data Flow it was opened from, whose component it renames while another is on screen', async () => {
    const guard = asking(), idIn = (ref: string, name: string) => `${ref}\\${name}.Outputs[Out].Columns[Id]`, lineageId = idIn('Package\\A', 'A-a')
    const tasks = ['A', 'B'].map(id => task(id, id, 'DataFlow'))
    const trace = {
      lineageId, columnName: 'Id', formattedType: 'i4', originComponentId: 'A-a', originComponentName: 'A-a', upstreamComponentIds: [], downstreamComponentIds: [], highlightedComponentIds: ['A-a'], highlightedPathIds: [],
      errorBranchPathIds: [], highlightedLineageIds: [lineageId], hops: [], diagnostics: []
    }
    const { host, properties, columnLineage, changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async ({ taskId }: { readonly taskId: string }) => {
        const read = flowOf(taskId)
        return { ...read, components: read.components.map(item => ({ ...item, refId: `${read.taskRefId}\\${item.id}` })), tracesByLineageId: taskId === 'A' ? { [lineageId]: trace } : {} }
      } },
      view: { dataFlowTasks: tasks, activeTaskId: 'A' }
    })
    const show = async (id: string) => {
      changeView({ activeTaskId: id })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(`${id}-a`) })
    }
    act(() => engines.at(-1)!.options.dataFlow!.onClickColumnPill('A-a', lineageId))
    expect(columnLineage.binding!.activeLineageId).toBe(lineageId)
    await edit(host, 'A-a')
    await type('Orders')
    await show('B')
    await act(async () => { expect(await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('ssis-editor:'))!)).toBe(true) })
    await show('A')
    expect(columnLineage.binding!.activeLineageId).toBe(idIn('Package\\A', 'Orders'))

    // Renamed on screen as well, and then the task with it.
    act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, 'A'))!.apply({ kind: 'dfComponent', packageId, taskId: 'A', componentId: 'A-a', componentName: 'Orders' }, 'dfComp:name', 'Sales') })
    expect(columnLineage.binding!.activeLineageId).toBe(idIn('Package\\A', 'Sales'))
    await act(async () => { changeView({ dataFlowTasks: [{ ...tasks[0]!, refId: 'Package\\Again', objectName: 'Again' }, tasks[1]!] }) })
    expect(columnLineage.binding!.activeLineageId).toBe(idIn('Package\\Again', 'Sales'))
  })

  it('checks the name in the Data Flow it was opened from, and leaves the one it was opened with alone', async () => {
    const guard = asking(), { changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async (input: { readonly taskId: string }) => flowOf(input.taskId) },
      view: { dataFlowTasks: ['A', 'B'].map(id => task(id, id, 'DataFlow')), activeTaskId: 'A' }
    })
    await act(async () => { engines.at(-1)!.options.dataFlow!.onDoubleClickComponent('A-a') })
    changeView({ activeTaskId: 'B' })
    await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe('B-a') })
    const problem = () => editors()[0]!.querySelector('[role="alert"]')?.textContent
    await type('B-b')
    expect(problem()).toBeUndefined()
    await type('A-b')
    expect(problem()).toContain('An item named "A-b" already exists in this scope.')
    await type('A-a')
    expect(problem()).toBeUndefined()
  })

  it('is applied without a new name also when the one it was opened with is another task\'s by now', async () => {
    const guard = asking(), { host, engine, properties } = await mountDesigner('Control Flow', nightly, 2, { bind: guard.bind, studio: guard.studio })
    await edit(host, 'b')
    const source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    act(() => { source.apply({ kind: 'executable', packageId, executableId: 'b', executableName: 'Prepare' }, 'exec:objectName', 'Earlier') })
    act(() => { source.apply({ kind: 'executable', packageId, executableId: 'a', executableName: 'Child' }, 'exec:objectName', 'Prepare') })
    await act(async () => { editors()[0]!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click() })
    await act(async () => { expect(await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('ssis-editor:'))!)).toBe(true) })
    expect(editors()).toEqual([])
    expect(engine.items.map(item => (item as unknown as { executable: SsisExecutableDto }).executable.objectName)).toEqual(['Prepare', 'Earlier'])
  })

  it('of a component whose Data Flow was read again out of view lets go of what is gone, and that is fitted once it is shown', async () => {
    const guard = asking()
    let y = 80, gone = false
    const read = (id: string) => ({ ...flowOf(id), components: flowOf(id).components.filter(item => !gone || item.id !== 'A-b'), taskLayout: { nodes: { [`Package\\${id}\\a`]: saved(60, y), [`${flowRef}\\a`]: saved(60, y), [`${flowRef}\\b`]: saved(60, y + 180) }, annotations: [] } })
    const { host, properties, changeView, changeStudio } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async (input: { readonly taskId: string }) => read(input.taskId) },
      view: { dataFlowTasks: ['A', 'B'].map(id => task(id, id, 'DataFlow')), activeTaskId: 'A' }
    })
    const show = async (id: string) => {
      changeView({ activeTaskId: id })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(`${id}-a`) })
    }
    await edit(host, 'A-a')
    await type('Typed')
    await show('B')
    act(() => { properties.open({ kind: 'dfComponent', packageId, taskId: 'A', componentId: 'A-b', componentName: 'A-b' }) })
    y = 3_000; gone = true
    await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } }) })
    await act(async () => {})
    expect(properties.target).toMatchObject({ kind: 'package', packageId })
    const fits = engines.at(-1)!.fits
    await show('A')
    expect(engines.at(-1)!.fits).toBe(fits + 1)
    expect(nameField().value).toBe('Typed')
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
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '@[User::Rows] > 0', logicalAnd: true, disabled: false }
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
    await act(async () => { host.querySelector<HTMLButtonElement>(inFlow ? 'button[title^="Save Data Flow pipeline"]' : 'button[title^="Save logical changes"]')!.click() })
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
  it.each(['available', 'unavailable'])('keeps the applied query and only refreshes columns when planning is %s', async planning => {
    const { source, script, path, id } = readingFlow()
    const saved = { ...source, sqlCommand: 'SELECT Id, Total FROM dbo.Orders' }
    const sqlCommand = 'SELECT Id, Total, CustomerId, Quantity FROM dbo.Orders'
    const applied = applyOleDbSourceConfig(saved, {
      ...parseOleDbSourceConfig(saved), sqlCommand, description: 'Draft', connectionManagerRef: 'Package.ConnectionManagers[Current]'
    })
    const outputColumns = ['Id', 'Total', 'CustomerId', 'Quantity'].map(name => ({ name, lineageId: id(name), dataType: 'i4' }))
    const refreshed = {
      ...saved, outputs: [{ ...saved.outputs[0]!, columnCount: 4 }],
      outputDetails: [{ ...saved.outputDetails![0]!, outputColumns }],
      columns: outputColumns.map(column => ({ ...saved.columns[0]!, ...column }))
    }
    const fromDisk = { ...flow, components: [refreshed, script], paths: [path] }
    const refreshMetadata = vi.fn(async () => ({ ok: true, componentId: 'a', message: 'Refreshed 4 columns', dataFlow: fromDisk }))
    const planSchemaPropagation = vi.fn(async (_input: { components: readonly SsisDataFlowComponentDto[] }) => {
      if (planning === 'unavailable') throw new Error('No plan')
      return { plan: { totalCount: 0 }, dataFlow: fromDisk }
    })
    const sessions = sessionStore()
    const live = [{ id: 'workbench', server: 'Test' }]
    const { host, press, engine, properties } = await mountDesigner('Data Flow', nightly, 2, {
      sessions, workbench: { connections: { getSnapshot: () => live, subscribe: () => () => {} } },
      studio: { loadDataFlow: async () => ({ ...fromDisk, components: [applied, script] }), refreshMetadata, planSchemaPropagation }
    })
    const history = sessions.get(packageId)!.dataFlows.get(flowId)!.history
    act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply(
      { kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:description', 'Unsaved'
    ) })
    act(() => engine.options.dataFlow!.onSelectComponents(new Set(['a'])))
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    expect(refreshMetadata).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'workbench', sqlCommand, persistToDisk: false }))
    const planned = planSchemaPropagation.mock.lastCall![0].components[0]!
    expect(planned.properties).toContainEqual(expect.objectContaining({ name: 'SqlCommand', value: sqlCommand }))
    expect(planned.outputDetails![0]!.outputColumns).toEqual(outputColumns)
    expect(history.current.components[0]).toMatchObject({ sqlCommand, description: 'Unsaved', connections: applied.connections, properties: applied.properties })
    expect(history.current.components[0]!.outputDetails![0]!.outputColumns).toEqual(outputColumns)
    act(() => canvas(host).undo())
    expect(history.current.components[0]!.sqlCommand).toBe(sqlCommand)
    expect(history.current.components[0]!.outputDetails![0]!.outputColumns).toHaveLength(2)
  })

  it('keeps the current destination mapping when refreshing external input metadata', async () => {
    const { source, script, path } = readingFlow()
    const externalMetadataColumns = ['Manual', 'Id'].map(name => ({ id: name, name, dataType: 'i4' }))
    const input = script.inputDetails![0]!
    const destination = (target: string, columns: typeof externalMetadataColumns) => ({
      ...script, kind: 'OleDbDestination', role: 'Destination', componentClassId: 'Microsoft.OLEDBDestination',
      inputDetails: [{ ...input, inputColumns: [{ ...input.inputColumns[0]!, externalMetadataColumnId: target }], externalMetadataColumns: columns }]
    } as SsisDataFlowComponentDto)
    const added = [...externalMetadataColumns, { id: 'Total', name: 'Total', dataType: 'i8' }]
    const original = { ...flow, paths: [path], components: [source, destination('Manual', externalMetadataColumns)] }
    const refreshMetadata = async () => ({
      ok: true, componentId: 's', message: 'Refreshed 3 columns', dataFlow: { ...original, components: [source, destination('Id', added)] }
    })
    const sessions = sessionStore()
    const { press, engine } = await mountDesigner('Data Flow', nightly, 2, {
      sessions, studio: { loadDataFlow: async () => original, refreshMetadata, planSchemaPropagation: async () => { throw new Error('No plan') } }
    })
    act(() => engine.options.dataFlow!.onSelectComponents(new Set(['s'])))
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    const sink = sessions.get(packageId)!.dataFlows.get(flowId)!.history.current.components[1]!
    expect(sink.inputDetails![0]).toMatchObject({ inputColumns: [{ externalMetadataColumnId: 'Manual' }], externalMetadataColumns: added })
    expect(sink.outputs).toHaveLength(0)
  })

  it('keeps Auto-Map tied to the original destination through Apply, reopen, Save and Undo', async () => {
    const guard = asking(), { source, script, path } = readingFlow()
    const input = script.inputDetails![0]!
    const externalMetadataColumns = ['Manual', 'Id'].map(name => ({ id: name, refId: name, name, dataType: 'i4' }))
    const destination: SsisDataFlowComponentDto = {
      ...script, kind: 'OleDbDestination', componentClassId: 'Microsoft.OLEDBDestination', role: 'Destination',
      openRowset: 'FirstTable', inputDetails: [{
        ...input, externalMetadataColumns,
        inputColumns: [{ ...input.inputColumns[0]!, externalMetadataColumnId: 'Manual' }]
      }]
    }
    const original = { ...flow, components: [source, destination], paths: [path] }
    const saveDataFlow = vi.fn(async ({ components }: { readonly components: readonly SsisDataFlowComponentDto[] }) => ({
      // The backend projects the saved OpenRowset property onto the component used by the refresh drawer.
      dataFlow: { ...original, components: components.map(item => ({
        ...original.components.find(c => c.id === item.id), ...item,
        openRowset: item.properties?.find(p => p.name === 'OpenRowset')?.value
      })) }
    }))
    const refreshMetadata = vi.fn(async () => ({
      ok: true, componentId: 's', message: 'Refreshed 2 columns',
      dataFlow: { ...original, components: [source, { ...destination, openRowset: 'SecondTable' }] }
    }))
    const { host, press, engine } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: {
        ...guard.studio, loadDataFlow: async () => original, saveDataFlow, refreshMetadata,
        planSchemaPropagation: async () => { throw new Error('No plan') }
      }
    })
    const button = (label: string) => [...editors()[0]!.querySelectorAll('button')].find(el => el.textContent?.includes(label))!
    const click = (label: string) => act(async () => { button(label).click() })
    const changeTable = (name: string) => act(async () => {
      const field = editors()[0]!.querySelector<HTMLInputElement>('input[placeholder="[dw].[FactSales]"]')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, name)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const checkMappings = async (disabled: boolean) => {
      await edit(host, 's')
      await click('Column Mappings')
      expect(button('Auto-Map by Name').disabled).toBe(disabled)
      expect(editors()[0]!.querySelector<HTMLInputElement>('input[aria-label="Destination External Column"]')!.value).toBe('Manual')
      await click('Cancel')
    }
    await edit(host, 's')
    await changeTable('SecondTable')
    await click('Apply Changes')
    await checkMappings(true)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const saved = saveDataFlow.mock.lastCall![0].components.find(c => c.id === 's')!
    expect(saved.inputDetails![0]!.externalMetadataColumns).toEqual(externalMetadataColumns)
    expect(saved.inputDetails![0]!.inputColumns).toMatchObject([{ externalMetadataColumnId: 'Manual' }])
    await checkMappings(true)
    await act(async () => { canvas(host).undo() })
    await checkMappings(false)
    await act(async () => { canvas(host).redo() })
    await checkMappings(true)
    await edit(host, 's')
    await changeTable('FirstTable')
    await click('Column Mappings')
    expect(button('Auto-Map by Name').disabled).toBe(false)
    await click('Cancel')
    await click('Discard & Close')
    act(() => engine.options.dataFlow!.onSelectComponents(new Set(['s'])))
    await press('Refresh Metadata')
    await press('Run Metadata Refresh')
    expect(refreshMetadata).toHaveBeenCalledWith(expect.objectContaining({ componentId: 's', tableName: 'SecondTable' }))
    await checkMappings(false)
    await act(async () => { canvas(host).undo() })
    await checkMappings(true)
    await act(async () => { canvas(host).redo() })
    await checkMappings(false)
    await edit(host, 's')
    await changeTable('FirstTable')
    await click('Column Mappings')
    expect(button('Auto-Map by Name').disabled).toBe(true)
  })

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

  // Another source starts under the name that the source takes over, and gets that name back at the end.
  it.each([0, 1, 2, 3])('of a component reads its source\'s columns after sources swapped names and the task was renamed, with a change made after %i of 3 steps', async edited => {
    const guard = asking(), saveDataFlow = savedFlow(), { source, script, path, id } = readingFlow(), mine = task(flowId, 'Load', 'DataFlow')
    const other: SsisDataFlowComponentDto = { ...withComponentRefId({ ...source, id: 'o' }, `${flowRef}\\Orders`), name: 'Orders' }
    const { host, properties, changeView } = await mountDesigner('Data Flow', nightly, 3, {
      bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async () => ({ ...flow, components: [source, script, other], paths: [path] }) },
      view: { dataFlowTasks: [{ ...mine, refId: flowRef }] }
    })
    const rename = (componentId: string, from: string, to: string) => act(() => {
      expect(properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId, componentName: from }, 'dfComp:name', to)).not.toBe(false)
    })
    await edit(host, 's')
    const steps = [
      () => { rename('o', 'Orders', 'Spare'); rename('a', 'a', 'Orders') },
      () => act(async () => { changeView({ dataFlowTasks: [{ ...mine, refId: 'Package\\Again', objectName: 'Again' }] }) }),
      () => { rename('a', 'Orders', 'Final'); rename('o', 'Spare', 'Orders') }
    ]
    for (const [index, step] of steps.entries()) {
      if (index === edited) await includeTotal()
      await step()
    }
    if (edited === steps.length) await includeTotal()
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const [savedSource, savedScript, savedOther] = saveDataFlow.mock.lastCall![0].components as unknown as readonly SsisDataFlowComponentDto[]
    const nowIn = (name: string) => (value: string) => value.replace(`${flowRef}\\a.`, `Package\\Again\\${name}.`)
    expect(savedScript!.inputDetails![0]!.inputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(id).map(nowIn('Final')))
    expect(savedScript!.inputDetails![0]!.refId).toBe('Package\\Again\\s.Inputs[In]')
    expect(savedSource!.outputDetails![0]!.outputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(id).map(nowIn('Final')))
    expect(savedOther!.outputDetails![0]!.outputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(id).map(nowIn('Orders')))
    const paths = (saveDataFlow.mock.lastCall![0] as unknown as { readonly paths: readonly { readonly startId: string; readonly endId: string }[] }).paths
    expect(paths).toMatchObject([{ startId: 'Package\\Again\\Final.Outputs[Out]', endId: 'Package\\Again\\s.Inputs[In]' }])
  })

  it('of a component follows it while another Data Flow is on screen, and reads the columns under the names of then', async () => {
    const guard = asking(), saveDataFlow = savedFlow(), { source, script, path, id } = readingFlow(), mine = { ...task(flowId, 'Load', 'DataFlow'), refId: flowRef }, second = task('B', 'B', 'DataFlow')
    const { host, properties, changeView } = await mountDesigner('Data Flow', nightly, 2, {
      bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async ({ taskId }: { readonly taskId: string }) => taskId === 'B' ? flowOf('B') : { ...flow, components: [source, script], paths: [path] } },
      view: { dataFlowTasks: [mine, second] }
    })
    const show = async (taskId: string, first: string) => {
      changeView({ activeTaskId: taskId })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(first) })
    }
    await edit(host, 's')
    await show('B', 'B-a')
    await act(async () => { changeView({ dataFlowTasks: [{ ...mine, refId: 'Package\\Again', objectName: 'Again' }, second] }) })
    await show(flowId, 'a')
    act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:name', 'Orders') })
    await includeTotal()
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const saved = saveDataFlow.mock.lastCall![0].components[1] as unknown as SsisDataFlowComponentDto
    expect(saved.inputDetails![0]!.inputColumns.map(col => col.lineageId)).toEqual(['Id', 'Total'].map(name => id(name).replace(`${flowRef}\\a.`, 'Package\\Again\\Orders.')))
  })

  it('of a component without changes shows the columns that a change before it lets arrive, and stays without changes', async () => {
    const guard = asking(), { source, script, path } = readingFlow()
    const { host, properties } = await mountDesigner('Data Flow', nightly, 3, { bind: guard.bind, studio: { ...guard.studio, loadDataFlow: async () => {
      const inRef = `${flowRef}\\m.Inputs[In]`, outRef = `${flowRef}\\m.Outputs[Out]`
      const passing: SsisDataFlowComponentDto = {
        ...component('m', 'Multicast'), refId: `${flowRef}\\m`, inputs: [{ id: inRef, refId: inRef, name: 'In', isErrorOut: false, columnCount: 0 }], outputs: [{ id: outRef, refId: outRef, name: 'Out', isErrorOut: false, columnCount: 0, synchronousInputId: inRef }],
        inputDetails: [{ id: inRef, refId: inRef, name: 'In', externalMetadataColumns: [], inputColumns: [] }], outputDetails: [{ id: outRef, refId: outRef, name: 'Out', isErrorOut: false, synchronousInputId: inRef, externalMetadataColumns: [], outputColumns: [] }]
      }
      return { ...flow, components: [source, passing, script], paths: [
        { ...path, targetComponentId: 'm', endId: inRef, targetInputId: inRef },
        { ...path, id: 'q', refId: 'q', sourceComponentId: 'm', startId: outRef, sourceOutputId: outRef }
      ] }
    } } })
    const editorIds = () => guard.ids().filter(id => id.startsWith('ssis-editor:'))
    await edit(host, 's')
    await act(async () => { [...editors()[0]!.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent!.includes('Input Columns'))!.click() })
    const total = () => editors()[0]!.querySelector('input[aria-label="Include upstream column Total"]')
    expect(total()).toBeTruthy()
    act(() => { canvas(host).deleteSelection!(undefined, 'p') })
    expect(total()).toBeNull()
    expect(editorIds()).toEqual([])
    act(() => { canvas(host).undo() })
    expect(total()).toBeTruthy()
    expect(editorIds()).toEqual([])
    act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: 'a', componentName: 'a' }, 'dfComp:name', 'Orders') })
    expect(editorIds()).toEqual([])
    expect(editors()).toHaveLength(1)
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
    const save = () => act(async () => { host.querySelector<HTMLButtonElement>(inFlow ? 'button[title^="Save Data Flow pipeline"]' : 'button[title^="Save logical changes"]')!.click() })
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
    const constraint = { id: 'pc', refId: 'Package.PrecedenceConstraints[C]', dtsId: '{pc}', objectName: 'C', fromRefId: 'Package\\Prepare', toRefId: 'Package\\Child', value: 'Success', evalOp: 'Constraint', expression: '@[User::Rows] > 0', logicalAnd: true, disabled: false }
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

  it.each([
    ['another one took its name', true, false], ['another one took its name and the package was read again', true, true], ['the package was read again', false, true], ['nothing else happened', false, false]
  ])('of a deleted component is not applied to a new one with its id, after %s', async (_, renamed, reread) => {
    const guard = asking('save', 'discard'), ref = (name: string) => `${flowRef}\\${name}`
    let names = ['Sort', 'Sort 1']
    const onDisk = () => ({ ...flow, components: names.map(name => ({ ...component(name, 'Sort'), id: ref(name) })) })
    const saveDataFlow = vi.fn(async ({ components }: { components: readonly { readonly name: string }[] }) => { names = components.map(item => item.name); return { dataFlow: onDisk() } })
    const { host, properties, changeStudio } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, saveDataFlow, loadDataFlow: async () => onDisk() } })
    const save = () => act(async () => { host.querySelector<HTMLButtonElement>('button[title^="Save Data Flow pipeline"]')!.click() })
    const shown = () => engines.at(-1)!.items.map(item => (item as unknown as { component: SsisDataFlowComponentDto }).component)
    const target = renamed ? 'Sort 1' : 'Sort'
    await edit(host, ref(target))
    await act(async () => { canvas(host).deleteSelection!(ref(target)) })
    if (renamed) act(() => { properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!.apply({ kind: 'dfComponent', packageId, taskId: flowId, componentId: ref('Sort'), componentName: 'Sort' }, 'dfComp:name', 'Sort 1') })
    await save()
    expect(names).toEqual(['Sort 1'])
    if (reread) {
      changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } })
      await act(async () => {})
    }
    await act(async () => { host.querySelector('[data-ssis-df-toolbox-kind="Sort"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(shown().map(item => item.id)).toEqual([ref('Sort 1'), ref('Sort')])

    await type('Meant for the deleted one')
    await act(async () => { expect(await guard.dirty.confirmPackageEditorsDirty(packageId)).toBe(false) })
    expect(editors()[0]!.querySelector('[role="alert"]')?.textContent).toContain('This component is no longer on the canvas.')
    expect(shown().map(item => item.name)).toEqual(['Sort 1', 'Sort'])
    // Opening the new one does not bring forward the editor of the deleted one.
    await edit(host, ref('Sort'))
    expect(guard.asked).toHaveLength(2)
    expect(nameField().value).toBe('Sort')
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
    await press('Editor View')
    expect(field(label).value).toBe('Renamed')

    await retype(label, name)
    fails = false
    await act(async () => { await guard.dirty.dirtyCloseGuard.saveDocument(guard.ids().find(id => id.startsWith('ssis-editor:'))!) })
    expect(editors()).toEqual([])
    await act(async () => { host.querySelector<HTMLButtonElement>(inFlow ? 'button[title^="Save Data Flow pipeline"]' : 'button[title^="Save logical changes"]')!.click() })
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

  it.each(['Control Flow', 'Data Flow'] as const)('opens a script tab from the %s canvas Edit Script command (F7)', async designer => {
    const openScript = vi.fn(async () => ({}))
    const legacy = vi.fn()
    stubInspection()
    const graph = { ...nightly, executables: [scriptTask, nightly.executables[1]!] }
    const { host, engine } = await mountDesigner(designer, graph, 2, { openScript, studio: { ...scriptStudio(), openScript: legacy } })
    act(() => {
      if (designer === 'Data Flow') engine.options.dataFlow!.onSelectComponents(new Set(['s']))
      else engine.options.onSelectNodes(new Set(['s']))
    })
    const id = host.querySelector('[data-ssis-controller-id]')?.getAttribute('data-ssis-controller-id') ?? packageId
    await act(async () => { getSsisCanvasController(id)!.editScript!() })
    await vi.waitFor(() => expect(openScript).toHaveBeenCalledWith(expect.objectContaining({
      packageId, sourcePath: 'scripts/Print', targetId: designer === 'Data Flow' ? scriptFlow.components[0]!.refId : scriptTask.dtsId,
      kind: designer === 'Data Flow' ? 'scriptComponent' : 'scriptTask'
    })))
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each([
    ['Control Flow', 'nowhere'], ['Control Flow', 'the same editor'], ['Control Flow', 'another editor'],
    ['Data Flow', 'nowhere'], ['Data Flow', 'the same editor'], ['Data Flow', 'another editor']
  ] as const)('of the %s closes when its script opens late unless it would take text with it, typed since in: %s', async (designer, where) => {
    const guard = asking(), opening = later(), openScript = vi.fn(() => opening.done)
    stubInspection()
    const graph = { ...nightly, executables: [scriptTask, nightly.executables[1]!] }
    const { host, press } = await mountDesigner(designer, graph, 2, { openScript, bind: guard.bind, studio: { ...guard.studio, ...scriptStudio() } })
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
    const { host } = await mountDesigner(designer, { ...nightly, executables: [scriptTask, nightly.executables[1]!] }, 2, { openScript: async () => {}, bind: guard.bind, studio: { ...guard.studio, ...scriptStudio() } })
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

  it.each(['out of view', 'when it is shown', 'by a reload'] as const)('leaves a pinned component in Properties when its Data Flow is read again %s under a task name that is not saved', async how => {
    const guard = asking(), ref = `${flowRef} all`, renamed = { ...loadTask, objectName: 'Load all', refId: ref }, other = task('B', 'B', 'DataFlow')
    const onDisk = { ...flow, components: flow.components.map(item => ({ ...item, id: item.refId })) }
    const loadDataFlow = vi.fn(async ({ taskId }: { readonly taskId: string }) => taskId === flowId ? onDisk : flowOf(taskId))
    const { host, properties, changeView, changeStudio } = await mountDesigner('Data Flow', nightly, 2, { bind: guard.bind, studio: { ...guard.studio, loadDataFlow }, view: { dataFlowTasks: [loadTask, other] } })
    const show = async (id: string, first: string) => {
      changeView({ activeTaskId: id })
      await vi.waitFor(async () => { await act(async () => {}); expect(engines.at(-1)!.items[0]!.id).toBe(first) })
    }
    changeView({ dataFlowTasks: [renamed, other] })
    if (how === 'out of view') await edit(host, `${ref}\\a`)
    const target = { kind: 'dfComponent', packageId, taskId: flowId, componentId: `${ref}\\b`, componentName: 'b' } as const
    act(() => { properties.open(target); properties.setPinned(true) })
    loadDataFlow.mockClear()
    if (how === 'by a reload') await act(async () => { changeStudio({ packageReloadSeqByPackage: { [packageId]: 1 } }) })
    else {
      await show('B', 'B-a')
      changeView({ dataFlowTasks: [other] })
      changeView({ dataFlowTasks: [renamed, other] })
      if (how === 'when it is shown') await show(flowId, `${ref}\\a`)
    }
    await act(async () => {})
    expect(loadDataFlow.mock.calls.filter(([input]) => input.taskId === flowId)).toHaveLength(1)
    expect(properties.target).toEqual(target)
    expect(properties.pinned).toBe(true)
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
    expect(host.textContent).toContain('No Data Flow Tasks yet')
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
