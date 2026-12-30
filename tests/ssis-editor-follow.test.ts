// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDataFlowComponentDto, SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisNodeGeometryDto, SsisPackageGraphDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import {
  parseExecuteSqlConfig, parseForEachLoopConfigResult, parseScriptTaskConfigResult, serializeExecuteSqlConfig, serializeForEachLoopConfig, serializeScriptTaskConfig
} from '../src/shared/ssis-studio/editor-codecs'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import { PackageDesignerSessionStore, type PackageDesignerStoreHost } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import type { SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { registerExpressionEditorHook, type SsisExpressionEditorResult } from '../src/shared/ssis-studio/expression-hook'
import SsisEditorModal, { type SsisEditorModalProps } from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import { packageLinks } from './fixtures/package-links'
import {
  liveSourceKeyForDataFlow,
  liveSourceKeyForPackage,
  SsisPropertiesStore
} from '../src/renderer/src/ssis-studio/properties/properties-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface Placed { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
interface FakeEngine { readonly options: SsisCanvasOptions; items: readonly Placed[] }
const engines = vi.hoisted((): FakeEngine[] => [])
vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => ({
  SsisCanvasEngine: class {
    items: readonly Placed[]
    constructor(readonly options: SsisCanvasOptions) {
      this.items = options.dataFlow?.scene.components ?? options.scene.nodes
      engines.push(this)
      queueMicrotask(() => { options.onInitialized?.() })
    }
    isReady() { return true }
    canDraw() { return true }
    colors() {}
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 320, height: 240 } }
    setCamera() {}
    revealNextRunningTask() {}
    cancelRunReveal() {}
    zoomToFit() {}
    setRunActive() {}
    redraw() {}
    update(scene: { nodes: readonly Placed[] }) { this.items = scene.nodes }
    updateDataFlow(scene: { components: readonly Placed[] }) { this.items = scene.components }
    hitTestClient() { return { kind: 'canvas' } }
    hitTestDataFlowClient() { return { kind: 'canvas' } }
    setColors() {}
    setSurface() {}
    setActive() {}
    dispose() {}
  }
}))

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  document.body.innerHTML = ''
  engines.length = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  act(() => { root.render(element) })
  return {
    host,
    rerender: (next: ReturnType<typeof createElement>) => act(() => { root.render(next) })
  }
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function clickButton(root: ParentNode, label: string) {
  const btn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === label || b.textContent?.includes(label))
  expect(btn, `Expected button "${label}"`).toBeTruthy()
  act(() => { btn!.click() })
}

function makeSqlXml(timeOut: number, sql = 'SELECT 1'): string {
  const base = parseExecuteSqlConfig(undefined)
  return serializeExecuteSqlConfig({ ...base, timeOut, sqlStatementSource: sql })
}

function makeExec(overrides: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id: '{11111111-1111-1111-1111-111111111111}',
    refId: 'Package\\Exec SQL',
    dtsId: '{11111111-1111-1111-1111-111111111111}',
    objectName: 'Exec SQL',
    creationName: 'Microsoft.ExecuteSQLTask',
    executableType: 'Microsoft.ExecuteSQLTask',
    kind: 'ExecuteSql',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    objectDataXml: makeSqlXml(30),
    ...overrides
  }
}

function makeConstraint(overrides: Partial<SsisPrecedenceConstraintDto> = {}): SsisPrecedenceConstraintDto {
  return {
    id: 'pc-1',
    refId: 'Package.PrecedenceConstraints[Constraint]',
    dtsId: '{22222222-2222-2222-2222-222222222222}',
    objectName: 'Constraint',
    fromRefId: 'Package\\Exec SQL',
    toRefId: 'Package\\Step 2',
    value: 'Success',
    evalOp: 'Constraint',
    logicalAnd: true,
    disabled: false,
    ...overrides
  }
}

function makeOleDbSource(overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id: 'comp-1',
    refId: 'Package\\DFT\\OLE DB Source',
    name: 'OLE DB Source',
    componentClassId: 'Microsoft.OLEDBSource',
    kind: 'OleDbSource',
    role: 'Source',
    displayLabel: 'OLE DB Source',
    sqlCommand: 'SELECT 1',
    inputs: [],
    outputs: [{ id: 'out-1', refId: 'Package\\DFT\\OLE DB Source.Outputs[Out]', name: 'Output', isErrorOut: false, columnCount: 0 }],
    columns: [],
    properties: [
      { name: 'AccessMode', value: '2', dataType: 'System.Int32' },
      { name: 'SqlCommand', value: 'SELECT 1', dataType: 'System.String' },
      { name: 'CommandTimeout', value: '30', dataType: 'System.Int32' }
    ],
    ...overrides
  }
}

function scriptComponent(refId: string, overrides: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    ...makeOleDbSource(), id: refId, refId, name: refId.split('\\').at(-1)!, componentClassId: 'Microsoft.ManagedComponentHost', kind: 'ScriptComponent', role: 'Transform', displayLabel: 'Script Component',
    sqlCommand: undefined, outputs: [], properties: [], ...overrides
  }
}

describe('an open editor and changes made beside it', () => {
  const packageId = '11111111-1111-4111-8111-111111111111'
  const flowId = '{44444444-4444-4444-8444-444444444444}'
  const flowRef = 'Package\\Load'
  const saved = (x: number, y: number): SsisNodeGeometryDto => ({ x, y, width: 228, height: 64 })

  const sqlTask = makeExec({ id: 'sql-1', dtsId: '{SQL-1}', refId: 'Package\\Exec SQL', objectName: 'Exec SQL', objectDataXml: makeSqlXml(30) })
  const step2 = makeExec({ id: 'sql-2', dtsId: '{SQL-2}', refId: 'Package\\Step 2', objectName: 'Step 2', objectDataXml: makeSqlXml(10) })
  const pc1 = makeConstraint({ id: 'pc-1', dtsId: '{PC-1}', fromRefId: sqlTask.refId, toRefId: step2.refId })
  const dfTask = makeExec({ id: flowId, dtsId: flowId, refId: flowRef, objectName: 'Load', creationName: 'Microsoft.Pipeline', kind: 'DataFlow', hasDataFlow: true, objectDataXml: undefined })

  const pkgGraph: SsisPackageGraphDto = {
    packageId,
    packageName: 'Nightly',
    relativePath: 'Nightly.dtsx',
    dtsId: `{${packageId}}`,
    refId: 'Package',
    protectionLevel: 'DontSaveSensitive',
    packageProperties: {
      objectName: 'Nightly',
      dtsId: `{${packageId}}`,
      protectionLevel: 'DontSaveSensitive',
      delayValidation: false,
      disableEventHandlers: false,
      propertyExpressions: []
    },
    executables: [sqlTask, step2, dfTask],
    precedenceConstraints: [pc1],
    eventHandlers: [],
    layout: {
      schemaVersion: 1,
      packageName: 'Nightly',
      seededFromDesignTime: false,
      controlFlow: {
        nodes: {
          [sqlTask.refId]: saved(60, 80),
          [step2.refId]: saved(60, 220),
          [dfTask.refId]: saved(340, 80)
        },
        annotations: []
      },
      dataFlows: {},
      eventHandlers: {}
    }
  }

  const dfSource = makeOleDbSource({ id: 'comp-src', refId: `${flowRef}\\OLE DB Source`, name: 'OLE DB Source' })
  const dfGraph: SsisDataFlowGraphDto = {
    packageId,
    packageName: 'Nightly',
    taskId: flowId,
    taskRefId: flowRef,
    taskName: 'Load',
    protectionLevel: 'DontSaveSensitive',
    components: [dfSource],
    paths: [],
    tracesByLineageId: {},
    diagnostics: [],
    hasCycles: false,
    cycleComponentIds: [],
    layout: pkgGraph.layout,
    taskLayout: { nodes: { [dfSource.refId]: saved(60, 80) }, annotations: [] },
    fileSha256: 'a'.repeat(64)
  }

  async function mountDesigner(kind: 'Control Flow' | 'Data Flow', graph = dfGraph, packageGraph = pkgGraph) {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    const snapshot = {
      workspace: { kind: 'standalone', name: 'Nightly.dtsx', displayLocation: 'Nightly.dtsx', trusted: true, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } },
      packageReloadSeqByPackage: {},
      extensions: null,
      extensionsTargetKey: null,
      extensionsLoading: false,
      extensionsError: '',
      winFormsSession: null,
      executionsByPackage: {},
      attachedViewersByPackage: {},
      liveViewersByPackage: {},
      diagnosticsByPackage: {},
      executionTargets: { selectedTargetId: 'auto', targets: [] },
      perfByPackage: {},
      heatMapEnabledByPackage: {},
      portabilityByPackage: {},
      sharedScripts: [],
      blueprints: [],
      connectionsByProject: { [packageId]: [] },
      testResults: {},
      testingConnectionIds: [],
      busy: false
    }
    const subscribe = () => () => {}
    const constant = (value: unknown) => ({ getSnapshot: () => value, subscribe })
    const links = packageLinks()
    const studio: Record<string, unknown> = {
      packageLinks: links,
      isLinking: (id: string) => links.isLocked(id),
      afterLink: (id: string, write: () => Promise<void>) => links.after(id, write),
      getSnapshot: () => snapshot,
      subscribe,
      loadPackageGraph: async () => packageGraph,
      loadDataFlow: async () => graph,
      registerActiveDocumentSaveHandler: () => () => {},
      registerDirtyDocument: () => ({ dispose() {} }),
      markDocumentClean: () => {},
      savePackageLayout: vi.fn(async () => ({}))
    }
    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore(), sessions = new PackageDesignerSessionStore(studio as unknown as PackageDesignerStoreHost)
    cleanups.push(() => sessions.dispose())
    const workbench = {
      platform: 'win32',
      commands: { execute: vi.fn() },
      notifications: { notify: vi.fn(), dismissByKey: vi.fn(), dropActions: vi.fn() },
      theme: constant({ active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }),
      connections: constant([]),
      settings: constant({ values: {} }),
      gestures: { ...constant({}), onGesture: subscribe, matches: () => false },
      menuTargets: { register: () => {} },
      ssisPanes: { ...constant({}), location: () => 'grid' },
      ssisDocuments: { properties, columnLineage, packages: sessions },
      ssisStudio: new Proxy(studio, { get: (target, key) => key in target ? target[key as string] : vi.fn().mockResolvedValue(undefined) })
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    let dfProps: Record<string, unknown> = {
      packageGraph: pkgGraph,
      dataFlowTasks: [dfTask],
      activeTaskId: flowId,
      onSelectTask: vi.fn(),
      getAuthoritativeSidecar: () => pkgGraph.layout,
      onSidecarLayoutUpdated: vi.fn()
    }
    const render = () => act(() => root.render(createElement(WorkbenchProvider, {
      workbench,
      children: kind === 'Control Flow'
        ? createElement(PackageDesignerTab, { packageId, packageName: 'Nightly.dtsx' })
        : createElement(DataFlowView, dfProps as unknown as Parameters<typeof DataFlowView>[0])
    })))
    render()
    await act(async () => {})
    const expectedCount = kind === 'Control Flow' ? 3 : graph.components.length
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(engines.some(e => e.items.length === expectedCount)).toBe(true)
    })
    return {
      host,
      properties,
      changedModel: () => sessions.get(packageId)!.dataFlows.get(flowId)!.history.current,
      changeDfProps: (patch: Record<string, unknown>) => {
        dfProps = { ...dfProps, ...patch }
        render()
      }
    }
  }

  const timeoutOf = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!

  it('shows a task\'s new settings while it has no changes, and leaves the focus where it is', async () => {
    const { host, properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!, source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const target = { kind: 'executable' as const, packageId, executableId: 'sql-1', executableName: 'Exec SQL' }
    const timeOut = () => source.describe(target)!.find(d => d.label === 'TimeOut')!
    const set = (value: string) => act(() => { source.apply(target, timeOut().id, value) })
    const shown = () => timeoutOf('Command Timeout Seconds').value
    const description = () => source.describe(target)!.find(d => d.label === 'Description')!
    const describeAs = (text: string) => act(() => { source.apply(target, description().id, text) })

    describeAs('First')
    act(() => { controller.editSelected!('sql-1') })
    expect(shown()).toBe('30')
    const beside = host.appendChild(document.createElement('input'))
    beside.focus()
    set('45')
    expect(shown()).toBe('45')
    expect(document.activeElement).toBe(beside)
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toContain('Unsaved')

    // An edit in the editor's own window keeps the keyboard there.
    const field = timeoutOf('Command Timeout Seconds')
    field.focus()
    set('50')
    describeAs('Second')
    expect(field.value).toBe('50')
    expect(document.activeElement).toBe(field)

    // With a change of its own it keeps that change, and what was set beside it, also when that is the value it opened with.
    act(() => { setInputValue(timeoutOf('Execute SQL Task Name'), 'Renamed') })
    set('30')
    describeAs('First')
    expect(timeoutOf('Execute SQL Task Name').value).toBe('Renamed')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(source.labelOf(target)).toBe('Renamed')
    expect(timeOut().value).toBe('30')
    expect(description().value).toBe('First')
  })

  it('shows them in the Properties Grid too, and after its own changes are dropped', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!, source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const target = { kind: 'executable' as const, packageId, executableId: 'sql-1', executableName: 'Exec SQL' }
    const set = (value: string) => act(() => { source.apply(target, source.describe(target)!.find(d => d.label === 'TimeOut')!.id, value) })
    act(() => { controller.editSelected!('sql-1') })
    act(() => { setInputValue(timeoutOf('Execute SQL Task Name'), 'Dropped') })
    set('45')
    clickButton(document.body, 'Properties Grid')
    clickButton(document.body, 'Discard & Switch')
    const fields = () => [...document.querySelectorAll<HTMLInputElement>('.ssis-editor-modal input')].map(field => field.value)
    expect(fields()).toContain('45')
    const search = document.querySelector<HTMLInputElement>('.ssis-editor-modal input[aria-label="Filter properties"]')!
    act(() => { setInputValue(search, 'TimeOut') })
    const rows = fields().length
    set('60')
    expect(fields()).toContain('60')
    expect(search.value).toBe('TimeOut')
    expect(fields()).toHaveLength(rows)
    expect(document.querySelector('.ssis-editor-modal')!.textContent).toContain('Editor View')
    clickButton(document.body, 'Editor View')
    expect(timeoutOf('Command Timeout Seconds').value).toBe('60')
    expect(timeoutOf('Execute SQL Task Name').value).toBe('Exec SQL')
  })

  it('shows a constraint\'s new outcome and the new names of its tasks', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!, source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const target = { kind: 'constraint' as const, packageId, constraintId: 'pc-1', constraintName: 'Constraint' }
    const value = () => source.describe(target)!.find(d => d.id === 'pc:value')!
    const outcome = () => document.querySelector<HTMLSelectElement>('select[aria-label="Constraint Outcome Value"]')!
    act(() => { controller.editSelected!(undefined, 'pc-1') })
    act(() => { source.apply(target, 'pc:value', 'Failure') })
    expect(outcome().value).toBe('Failure')
    const task = { kind: 'executable' as const, packageId, executableId: 'sql-2', executableName: 'Step 2' }
    const rename = (name: string) => act(() => { source.apply(task, source.describe(task)!.find(d => d.label === 'Name')!.id, name) })
    rename('Archive')
    expect(document.querySelector('.ssis-editor-modal')!.textContent).toContain('Archive')

    act(() => { setInputValue(timeoutOf('Precedence Constraint Name'), 'After load') })
    act(() => { source.apply(target, 'pc:value', 'Success') })
    rename('Step 2')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(value().value).toBe('Success')
  })

  it('shows the new names of the tasks of a constraint in an event handler', async () => {
    const mail = makeExec({ id: 'mail', dtsId: '{MAIL}', refId: 'Package.EventHandlers[OnError]\\Mail', objectName: 'Mail' })
    const log = makeExec({ id: 'log', dtsId: '{LOG}', refId: 'Package.EventHandlers[OnError]\\Log', objectName: 'Log' })
    const inHandler = makeConstraint({ id: 'pc-h', dtsId: '{PC-H}', fromRefId: mail.refId, toRefId: log.refId })
    const handler = { id: 'eh', refId: 'Package.EventHandlers[OnError]', dtsId: '{EH}', eventName: 'OnError', creationName: 'OnError', disabled: false, executables: [mail, log], precedenceConstraints: [inHandler], propertyExpressions: [], variables: [] } as unknown as SsisPackageGraphDto['eventHandlers'][number]
    const { host, properties } = await mountDesigner('Control Flow', dfGraph, { ...pkgGraph, eventHandlers: [handler] })
    const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => /Event Handlers/.test(item.getAttribute('aria-label') ?? item.textContent ?? ''))!
    await act(async () => { tab.click() })
    act(() => { getSsisCanvasController()!.editSelected!(undefined, 'pc-h') })
    const text = () => document.querySelector('.ssis-editor-modal')!.textContent
    expect(text()).toContain('Mail')
    const source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const task = { kind: 'executable' as const, packageId, executableId: 'log', executableName: 'Log' }
    act(() => { source.apply(task, source.describe(task)!.find(d => d.label === 'Name')!.id, 'Archive') })
    expect(text()).toContain('Archive')
    expect(text()).toContain('Mail')
    expect(text()).not.toContain('Package.EventHandlers[OnError]\\')
  })

  it('shows a component\'s new settings, and applies over them', async () => {
    const { properties } = await mountDesigner('Data Flow')
    const controller = getSsisCanvasController()!, source = properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!
    const target = { kind: 'dfComponent' as const, packageId, taskId: flowId, componentId: 'comp-src', componentName: 'OLE DB Source' }
    const timeOut = () => source.describe(target)!.find(d => d.label === 'CommandTimeout')!
    const set = (value: string) => act(() => { source.apply(target, timeOut().id, value) })
    act(() => { controller.editSelected!('comp-src') })
    expect(timeoutOf('OLE DB Source Timeout').value).toBe('30')
    set('45')
    expect(timeoutOf('OLE DB Source Timeout').value).toBe('45')
    act(() => { setInputValue(timeoutOf('OLE DB Source Name'), 'Orders') })
    set('30')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(source.labelOf(target)).toBe('Orders')
    expect(timeOut().value).toBe('30')
  })

  const sourceId = `${flowRef}\\OLE DB Source`, derivedId = `${flowRef}\\Script`
  const lineage = (ref: string) => `${ref}\\OLE DB Source.Outputs[Out].Columns[Id]`
  const piped: SsisDataFlowGraphDto = {
    ...dfGraph,
    components: [
      { ...dfSource, id: sourceId, outputs: [{ id: `${sourceId}.Outputs[Out]`, refId: `${sourceId}.Outputs[Out]`, name: 'Out', isErrorOut: false, columnCount: 1 }],
        outputDetails: [{ id: `${sourceId}.Outputs[Out]`, refId: `${sourceId}.Outputs[Out]`, name: 'Out', isErrorOut: false, externalMetadataColumns: [], outputColumns: [{ id: lineage(flowRef), refId: lineage(flowRef), lineageId: lineage(flowRef), name: 'Id', dataType: 'i4' }] }],
        columns: [{ id: lineage(flowRef), lineageId: lineage(flowRef), name: 'Id', dataType: 'i4', formattedType: 'i4' }] },
      { ...scriptComponent(derivedId), inputs: [{ id: `${derivedId}.Inputs[In]`, refId: `${derivedId}.Inputs[In]`, name: 'In', columnCount: 0 }] }
    ] as unknown as SsisDataFlowComponentDto[],
    paths: [{ id: 'path', refId: `${flowRef}.Paths[P]`, name: 'P', sourceComponentId: sourceId, targetComponentId: derivedId, sourceOutputId: `${sourceId}.Outputs[Out]`, targetInputId: `${derivedId}.Inputs[In]`, carriedLineageIds: [], startId: `${sourceId}.Outputs[Out]`, endId: `${derivedId}.Inputs[In]` }] as unknown as SsisDataFlowGraphDto['paths'],
    taskLayout: { nodes: { [sourceId]: saved(60, 80), [derivedId]: saved(60, 220) }, annotations: [] }
  }
  const columnBox = () => [...document.querySelectorAll<HTMLInputElement>('.ssis-editor-modal input[type="checkbox"]')].find(box => box.closest('tr, label, [role="row"]')?.textContent?.includes('Id'))

  it('shows that a column no longer arrives at the component', async () => {
    await mountDesigner('Data Flow', piped)
    const controller = getSsisCanvasController()!
    act(() => { controller.editSelected!(derivedId) })
    clickButton(document.body, 'Input Columns')
    expect(columnBox()).toBeTruthy()
    act(() => { controller.deleteSelection!(undefined, 'path') })
    expect(columnBox()).toBeUndefined()
    expect(document.querySelector('.ssis-editor-modal [role="tab"][aria-selected="true"]')!.textContent).toContain('Input Columns')
  })

  it('applies a column picked between two renames of the Data Flow Task under the last name', async () => {
    const { changeDfProps, changedModel } = await mountDesigner('Data Flow', piped)
    act(() => { getSsisCanvasController()!.editSelected!(derivedId) })
    clickButton(document.body, 'Input Columns')
    const renameTask = async (name: string) => {
      changeDfProps({ dataFlowTasks: [{ ...dfTask, refId: `Package\\${name}`, objectName: name }] })
      await act(async () => {})
    }
    await renameTask('Second')
    act(() => { columnBox()!.click() })
    await renameTask('Third')
    clickButton(document.body, 'Apply')
    await act(async () => {})
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const model = JSON.stringify(changedModel())
    expect(model).toContain('"usageType"')
    expect(model).toContain(JSON.stringify(lineage('Package\\Third')))
    expect(model).not.toContain('Second')
  })
})

const editor = (target: object, props: Partial<SsisEditorModalProps> = {}) => createElement(SsisEditorModal, {
  target: { onApply: vi.fn(), ...target }, packageId: 'pkg-1', connections: [], onClose: vi.fn(), ...props
} as SsisEditorModalProps)

/** An open editor of `item`, which `change` replaces from elsewhere. */
function openOn<T extends object>(kind: 'executable' | 'constraint' | 'component', item: T, props: Partial<SsisEditorModalProps> = {}, more: object = {}) {
  let live = item
  const onApply = vi.fn()
  const element = () => editor({ kind, [kind]: item, ...more, onApply, current: () => ({ [kind]: live, ...more }) }, props)
  const { host, rerender } = mount(element())
  return { host, onApply, change: (patch: Partial<T>) => { live = { ...live, ...patch }; rerender(element()) }, live: () => live, set: (next: T) => { live = next } }
}
const labelled = (host: ParentNode, label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
const selectedTab = (host: ParentNode) => host.querySelector('[role="tab"][aria-selected="true"]')!.textContent
const makeScript = (overrides: Partial<SsisExecutableDto> = {}) => makeExec({ kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', executableType: 'Microsoft.ScriptTask', objectName: 'Load', refId: 'Package\\Load', objectDataXml: undefined, ...overrides })

describe('each editor, given an item changed elsewhere', () => {
  const connection = { connectionManagerRef: 'Package.ConnectionManagers[Other]', connectionManagerId: 'Package.ConnectionManagers[Other]' }
  const changed = { objectName: 'After', description: 'New', disabled: true, delayValidation: true, propertyExpressions: [{ name: 'Disable', expression: '1 == 1' }] }
  const named = (kind: string, role: string, value: string) => ({
    kind, role, name: value, ...(value === 'After' ? connection : {}),
    outputs: [{ id: 'out', refId: 'out', name: `Out ${value}`, isErrorOut: false, columnCount: 1 }],
    outputDetails: [{ id: 'out', refId: 'out', name: `Out ${value}`, isErrorOut: false, externalMetadataColumns: [], properties: [{ name: 'FriendlyExpression', value: `1 + ${value.length}` }], outputColumns: [{ id: 'col', refId: 'col', lineageId: 'col', name: `Col ${value}`, dataType: 'wstr', length: value.length, properties: [] }] }],
    properties: [{ name: 'CommandTimeout', value: String(value.length) }, { name: 'FastLoadMaxInsertCommitSize', value: String(value.length) }, { name: 'ReadOnlyVariables', value: `User::${value}` }, { name: 'ReadWriteVariables', value: `User::Rw${value}` }]
  } as unknown as Partial<SsisDataFlowComponentDto>)
  const loopXml = (value: string) => serializeForEachLoopConfig({ ...parseForEachLoopConfigResult(undefined).config, variableMappings: [{ id: 'm', variableName: `User::${value}`, valueIndex: value.length }] })
  const scriptXml = (value: string) => serializeScriptTaskConfig({ ...parseScriptTaskConfigResult(undefined).config, readOnlyVariables: [`User::${value}`], entryPoint: value }, undefined)
  const forms: readonly (readonly [string, 'executable' | 'constraint' | 'component', object, object])[] = [
    ['Execute SQL Task', 'executable', makeExec(), { ...makeExec(), ...changed, objectDataXml: makeSqlXml(45, 'SELECT 2') }],
    ['Script Task', 'executable', makeScript({ objectDataXml: scriptXml('Before') }), { ...makeScript({ objectDataXml: scriptXml('After') }), ...changed }],
    ['For Loop', 'executable', makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP' }), { ...makeExec({ kind: 'ForLoop', creationName: 'STOCK:FORLOOP', attributes: { 'DTS:EvalExpression': '@i < 9' } }), ...changed }],
    ['Foreach Loop', 'executable', makeExec({ kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', forEachXml: loopXml('Before') }), { ...makeExec({ kind: 'ForEachLoop', creationName: 'STOCK:FOREACHLOOP', forEachXml: loopXml('After') }), ...changed }],
    ['task without an editor', 'executable', makeExec({ kind: 'Other' as never, creationName: 'Vendor.Task' }), { ...makeExec({ kind: 'Other' as never, creationName: 'Vendor.Task' }), ...changed }],
    ['constraint', 'constraint', makeConstraint(), makeConstraint({ value: 'Failure', objectName: 'After', logicalAnd: false })],
    ...([['OleDbSource', 'Source'], ['OleDbDestination', 'Destination'], ['FlatFileSource', 'Source'], ['FlatFileDestination', 'Destination'], ['DerivedColumn', 'Transform'], ['Lookup', 'Transform'], ['ConditionalSplit', 'Transform'], ['ScriptComponent', 'Transform'], ['Sort', 'Transform']] as const).map(([kind, role]) =>
      [kind, 'component', { ...makeOleDbSource(), ...named(kind, role, 'Before') }, { ...makeOleDbSource(), ...named(kind, role, 'After') }] as const)
  ]
  const shown = (host: HTMLElement) => {
    // An element that stays has its attributes in another order, and `checked` and `value` as it was first drawn.
    const read = () => [...host.querySelectorAll('*')].map(element => [
      element.tagName,
      ...[...element.attributes].filter(({ name }) => name !== 'checked' && name !== 'value').map(({ name, value }) => `${name}=${value.replace(/_r_\w+_|«r\w+»|:r\w+:/g, 'id')}`).sort(),
      element.children.length ? '' : element.textContent,
      `${(element as HTMLInputElement).value}|${(element as HTMLInputElement).checked}`
    ].join(' '))
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    if (!tabs.length) return [read()]
    return tabs.map(tab => { act(() => { tab.click() }); return read() })
  }

  it.each(forms)('shows it as one opened on it does: %s', (_, kind, before, after) => {
    const more = kind === 'component' ? { upstreamColumns: [] } : {}
    for (const forceGeneric of [false, true]) {
      const { host, change } = openOn(kind, before, {}, { ...more, ...(kind === 'constraint' ? {} : { forceGeneric }) })
      const was = shown(host)
      change(after)
      const now = shown(host)
      expect(now).not.toEqual(was)
      expect(now).toEqual(shown(mount(editor({ kind, [kind]: after, ...more, forceGeneric })).host))
    }
  })
})

describe('an open script editor and changes made beside it', () => {
  const externalized = (over: object = {}) => ({ ok: true, value: { externalized: true, initialized: true, tier: 'tierA', packages: [{ id: 'CsvHelper', version: '30.0.0' }], sharedLibraries: [], isLinked: false, sourcePath: 'scripts/Load', vstaProjectName: 'ST_1', language: 'CSharp', entryPoint: 'Main', readOnlyVariables: [], readWriteVariables: [], ...over } })
  function stubScripts(known: readonly string[], over: object = {}) {
    const inspectScriptTarget = vi.fn(async ({ targetId }: { targetId: string }) => known.includes(targetId) ? externalized(over) : { ok: false, error: 'No Script Task or Script Component found' })
    const updateScriptManifestReferences = vi.fn(async (_: { packages: readonly { id: string }[] }) => ({ ok: true, value: {} }))
    vi.stubGlobal('varia', { ssisStudio: { inspectScriptTarget, updateScriptManifestReferences } })
    return { inspectScriptTarget, updateScriptManifestReferences }
  }
  const addPackage = (host: HTMLElement, id: string) => {
    act(() => { setInputValue(labelled(host, 'NuGet Package ID'), id); setInputValue(labelled(host, 'NuGet Package Version'), '2.1.0') })
    act(() => { labelled(host, 'NuGet Package ID').closest('.ssis-ref-nuget-bar')!.querySelectorAll<HTMLButtonElement>('button').forEach(button => { if (button.textContent!.includes('Add')) button.click() }) })
  }

  it.each([
    ['task', 'executable', makeScript(), { refId: 'Package\\Load2', objectName: 'Load2' }, ['{11111111-1111-1111-1111-111111111111}', 'Package\\Load']],
    // Renaming its Data Flow Task gives a component another id as well, which the package file does not have yet.
    ['component', 'component', scriptComponent('Package\\Flow\\Load'), { id: 'Package\\Flow2\\Load', refId: 'Package\\Flow2\\Load' }, ['Package\\Flow\\Load']]
  ] as const)('keeps the script of a renamed %s, and saves references added after that', async (_, kind, item, renamed, known) => {
    const { updateScriptManifestReferences } = stubScripts(known)
    const { host, change, onApply } = openOn<object>(kind, item, {}, kind === 'component' ? { upstreamColumns: [] } : {})
    await act(async () => {})
    clickButton(host, 'References')
    change(renamed)
    await act(async () => {})
    expect(selectedTab(host)).toContain('References')
    expect(host.textContent).toContain('CsvHelper')
    addPackage(host, 'Dapper')
    clickButton(host, 'Apply')
    await act(async () => {})
    expect(updateScriptManifestReferences).toHaveBeenCalledTimes(1)
    expect(updateScriptManifestReferences.mock.calls[0]![0].packages.map(item => item.id)).toEqual(['CsvHelper', 'Dapper'])
    expect(onApply).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['executable', makeScript({ refId: 'Package\\Renamed' }), '{11111111-1111-1111-1111-111111111111}'],
    ['component', { ...scriptComponent('Package\\Flow\\Load'), refId: 'Package\\Flow\\Renamed' }, 'Package\\Flow\\Load']
  ] as const)('looks for the script of an %s under the id that a rename leaves', async (kind, item, id) => {
    const { inspectScriptTarget } = stubScripts([])
    openOn<object>(kind, item, {}, kind === 'component' ? { upstreamColumns: [] } : {})
    await act(async () => {})
    expect(inspectScriptTarget.mock.calls[0]![0].targetId).toBe(id)
  })

  it('keeps text that is not added yet', async () => {
    const { host, change } = openOn('executable', makeScript())
    clickButton(host, 'Variables')
    const custom = [...host.querySelectorAll<HTMLInputElement>('input[data-ssis-non-dirty="true"]')].find(field => field.type === 'text')!
    act(() => { setInputValue(custom, 'User::SourcePath') })
    change({ disabled: true })
    expect(custom.isConnected).toBe(true)
    expect(custom.value).toBe('User::SourcePath')
    clickButton(host, 'References')
    act(() => { setInputValue(labelled(host, 'NuGet Package ID'), 'Dapper') })
    change({ disabled: false })
    expect(labelled(host, 'NuGet Package ID').value).toBe('Dapper')
  })

  it('keeps showing what only the script itself tells about a protected task', async () => {
    stubScripts(['{11111111-1111-1111-1111-111111111111}'], { language: 'VisualBasic' })
    const { host, change } = openOn('executable', makeScript({ hasProtectedObjectData: true }))
    await act(async () => {})
    expect(host.textContent).toContain('preserved losslessly')
    change({ description: 'New' })
    expect(host.textContent).toContain('preserved losslessly')
  })

  it('says how linking went after the package was read again for it', async () => {
    stubScripts(['{11111111-1111-1111-1111-111111111111}'], { isLinked: true, sourcePath: 'shared-scripts/Audit' })
    const shared = { kind: 'scriptTask', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: 'Unused', usages: [] }
    const form: ReturnType<typeof openOn<SsisExecutableDto>> = openOn('executable', makeScript(), {
      sharedScripts: [shared] as never,
      onLinkSharedTaskScript: async (): Promise<SsisExecutableDto> => { form.set({ ...form.live(), description: 'Read again' }); await Promise.resolve(); return form.live() }
    })
    await act(async () => {})
    act(() => { [...form.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('role') !== 'radio' && button.textContent!.trim() === 'Link Shared Script')!.click() })
    form.change({})
    await act(async () => {})
    expect(form.host.textContent).toContain('Linked to shared-scripts/Audit.')
    expect([...form.host.querySelectorAll('input')].map(field => field.value)).toContain('Read again')
  })

  it('looks for the linked script of a task without a DTSID under the id of a save after the link', async () => {
    const task = (name: string) => makeScript({ id: `Package\\${name}`, refId: `Package\\${name}`, dtsId: '' }), { inspectScriptTarget } = stubScripts(['Package\\Load', 'Package\\Linked'], { isLinked: true, sourcePath: 'shared-scripts/Audit' })
    const { host, change } = openOn('executable', task('Load'), {
      sharedScripts: [{ kind: 'scriptTask', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: 'Unused', usages: [] }] as never,
      onLinkSharedTaskScript: async () => task('Linked')
    })
    await act(async () => {})
    act(() => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('role') !== 'radio' && button.textContent!.trim() === 'Link Shared Script')!.click() })
    await act(async () => {})
    const asked = () => inspectScriptTarget.mock.lastCall![0].targetId
    expect(asked()).toBe('Package\\Linked')
    change(task('Later'))
    await act(async () => {})
    expect(asked()).toBe('Package\\Later')
  })

  it('looks for a linked script under the id of a save after the link', async () => {
    const id = (name: string) => `Package\\Flow\\${name}`, { inspectScriptTarget } = stubScripts([id('Linked')], { isLinked: true, sourcePath: 'shared-scripts/Audit' })
    const shared = { kind: 'scriptComponent', sourcePath: 'shared-scripts/Audit', tier: 'tierA', usageSummary: 'Unused', usages: [] }
    const { host, change } = openOn('component', scriptComponent(id('Load')), {
      sharedScripts: [shared] as never,
      // The link saves the package first, which gives a renamed component its new id.
      onLinkSharedComponentScript: async () => scriptComponent(id('Linked'))
    }, { upstreamColumns: [] })
    await act(async () => {})
    act(() => { setInputValue(host.querySelector<HTMLSelectElement>('select[aria-label="Script Source"]')!, 'shared-scripts/Audit') })
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.trim() === 'Link')!.click() })
    const asked = () => inspectScriptTarget.mock.lastCall![0].targetId
    expect(asked()).toBe(id('Linked'))
    change({ id: id('Later'), refId: id('Later') })
    await act(async () => {})
    expect(asked()).toBe(id('Later'))
  })

  it('says how extracting went after the package was read again for it', async () => {
    const form = openOn('executable', makeScript({ hasProtectedObjectData: true }), {
      onExtractProtectedScript: async () => { form.set({ ...form.live(), hasProtectedObjectData: false, description: 'Read again' }); await Promise.resolve(); return true }
    })
    clickButton(form.host, 'Extract to Clean Git')
    form.change({})
    await act(async () => {})
    expect(form.host.textContent).toContain('Extracted script to Clean Git folder.')
    expect([...form.host.querySelectorAll('input')].map(field => field.value)).toContain('Read again')
  })

  it('shows the task as it is, and why its script did not open', async () => {
    const form = openOn('executable', makeScript(), { onEditScript: async () => { throw new Error('The script is locked') } })
    const values = () => [...form.host.querySelectorAll('input')].map(field => field.value)
    const name = [...form.host.querySelectorAll('input')].find(field => field.value === 'Load')!
    act(() => { setInputValue(name, 'Load all') })
    form.change({ description: 'New beside' })
    expect(values()).not.toContain('New beside')
    form.onApply.mockImplementation((updated: SsisExecutableDto) => { form.set({ ...form.live(), objectName: updated.objectName }); return true })
    clickButton(form.host, 'Edit Script')
    await act(async () => {})
    expect(form.host.textContent).toContain('The script is locked')
    expect(form.host.textContent).not.toContain('Unsaved')
    expect(values()).toEqual(expect.arrayContaining(['Load all', 'New beside']))
    form.change({ objectName: 'Changed since' })
    expect(form.host.textContent).toContain('The script is locked')
    expect(values()).toContain('Changed since')
  })
})

describe('an edit and a change made beside it', () => {
  it('leaves the edit when both come before the editor is drawn', () => {
    const { host, change, onApply } = openOn('executable', makeExec({ description: 'Old' }), {}, { forceGeneric: true })
    change({ description: 'Older' })
    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Reset Description"]')!.click()
      change({ objectName: 'New beside' })
    })
    clickButton(host, 'Apply Changes')
    expect(onApply.mock.calls[0]![0].description).toBeUndefined()
  })
})

describe('an editor with an Expression Editor open', () => {
  it('takes the expression, and shows the task as it is after that', async () => {
    let answer!: (result: SsisExpressionEditorResult) => void
    cleanups.push(registerExpressionEditorHook(() => new Promise(resolve => { answer = resolve })))
    const { host, change, onApply } = openOn('executable', makeExec())
    const press = () => act(() => { host.querySelector<HTMLButtonElement>('.ssis-ed-fx-btn')!.click() })
    const timeOut = () => labelled(host, 'Command Timeout Seconds').value

    press()
    change({ objectDataXml: makeSqlXml(45) })
    expect(timeOut()).toBe('30')
    await act(async () => { answer({ accepted: false, expression: '' }) })
    await vi.waitFor(async () => { await act(async () => {}); expect(timeOut()).toBe('45') })

    press()
    change({ objectDataXml: makeSqlXml(60) })
    await act(async () => { answer({ accepted: true, expression: '1 + 1' }) })
    // The form may take the item over from the next task on.
    await act(async () => { await new Promise(resolve => setTimeout(resolve)) })
    expect(timeOut()).toBe('45')
    clickButton(host, 'Apply Changes')
    expect(onApply.mock.calls[0]![0]).toMatchObject({ propertyExpressions: [{ expression: '1 + 1' }] })
  })

  it('shows the task as it is once an expression that held back Edit Script is cancelled', async () => {
    let answer!: (result: SsisExpressionEditorResult) => void, session!: Parameters<Parameters<typeof registerExpressionEditorHook>[0]>[1]
    cleanups.push(registerExpressionEditorHook((_, given) => { session = given; return new Promise(resolve => { answer = resolve }) }))
    const { host, change, onApply } = openOn('executable', makeScript({ propertyExpressions: [{ name: 'Disable', expression: '1 == 1' }] }), { onEditScript: vi.fn() })
    clickButton(host, 'Expressions')
    act(() => { [...host.querySelectorAll<HTMLButtonElement>('.ssis-ed-body button')].find(button => /expression/i.test(button.title + button.ariaLabel) && !/remove|delete/i.test(button.title + button.ariaLabel))!.click() })
    act(() => { session!.opened?.({ raise: vi.fn(), close: vi.fn() } as never); session!.edited?.(true) })
    change({ description: 'New beside' })
    clickButton(host, 'Script & Source')
    clickButton(host, 'Edit Script')
    await act(async () => {})
    expect(onApply).not.toHaveBeenCalled()
    await act(async () => { answer({ accepted: false, expression: '' }) })
    await vi.waitFor(async () => { await act(async () => {}); expect([...host.querySelectorAll('input')].map(field => field.value)).toContain('New beside') })
  })
})

describe('an open editor while a shared script is linked in its package', () => {
  it.each([['is done', true], ['has failed', false]])('neither applies nor changes before the link %s, and shows the task as it is after that', async (_, links) => {
    const lock = packageLinks(), workbench = { platform: 'win32', ssisStudio: { packageLinks: lock } } as unknown as Workbench
    let live = makeExec()
    const onApply = vi.fn(), onFollow = vi.fn()
    const element = () => createElement(WorkbenchProvider, { workbench, children: editor({ kind: 'executable', executable: makeExec(), current: () => ({ executable: live }), onApply, onFollow }) })
    const { host, rerender } = mount(element())
    const timeOut = () => labelled(host, 'Command Timeout Seconds').value
    const linkMeanwhile = async (work: () => void) => {
      let end!: () => void
      const run = lock.run('pkg-1', () => new Promise<void>((resolve, reject) => { end = links ? resolve : () => reject(new Error('No link')) })).catch(() => {})
      // The lock comes only after what the end of the link before set off.
      await vi.waitFor(async () => { await act(async () => {}); expect(lock.isLocked('pkg-1')).toBe(true) })
      work()
      await act(async () => { end(); await run })
    }

    await linkMeanwhile(() => {
      live = { ...live, objectDataXml: makeSqlXml(45) }
      rerender(element())
      expect(timeOut()).toBe('30')
      expect(onFollow).not.toHaveBeenCalled()
      clickButton(host, 'Apply Changes')
      expect(onApply).not.toHaveBeenCalled()
      expect(host.textContent).toContain('A shared script is still being linked in this package.')
    })
    expect(timeOut()).toBe('45')
    expect(onFollow).toHaveBeenCalledTimes(1)

    // What was typed stays, and is applied over the task as the form last showed it.
    act(() => { setInputValue(labelled(host, 'Execute SQL Task Name'), 'Renamed') })
    await linkMeanwhile(() => {
      live = { ...live, objectDataXml: makeSqlXml(60) }
      rerender(element())
      clickButton(host, 'Apply Changes')
      expect(onApply).not.toHaveBeenCalled()
    })
    expect(labelled(host, 'Execute SQL Task Name').value).toBe('Renamed')
    expect(onFollow).toHaveBeenCalledTimes(1)
    await vi.waitFor(async () => { await act(async () => {}); expect(host.textContent).not.toContain('still being linked') })
    clickButton(host, 'Apply Changes')
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply.mock.calls[0]![0].objectName).toBe('Renamed')
    expect(parseExecuteSqlConfig(onApply.mock.calls[0]![1].objectDataXml).timeOut).toBe(45)
  })
})
