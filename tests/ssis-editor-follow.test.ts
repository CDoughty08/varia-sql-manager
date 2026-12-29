// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDataFlowComponentDto, SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisNodeGeometryDto, SsisPackageGraphDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import { serializeExecuteSqlConfig, parseExecuteSqlConfig } from '../src/shared/ssis-studio/editor-codecs'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import type { SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { registerExpressionEditorHook, type SsisExpressionEditorResult } from '../src/shared/ssis-studio/expression-hook'
import SsisEditorModal, { type SsisEditorModalProps } from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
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
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 320, height: 240 } }
    setCamera() {}
    revealNextRunningTask() {}
    cancelRunReveal() {}
    zoomToFit() {}
    setRunActive() {}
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

  async function mountDesigner(kind: 'Control Flow' | 'Data Flow') {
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
    const studio: Record<string, unknown> = {
      getSnapshot: () => snapshot,
      subscribe,
      loadPackageGraph: async () => pkgGraph,
      loadDataFlow: async () => dfGraph,
      registerActiveDocumentSaveHandler: () => () => {},
      registerDirtyDocument: () => ({ dispose() {} })
    }
    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore()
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
      ssisDocuments: { properties, columnLineage },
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
    const expectedCount = kind === 'Control Flow' ? 3 : 1
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(engines.some(e => e.items.length === expectedCount)).toBe(true)
    })
    return {
      host,
      properties,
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
    timeoutOf('Command Timeout Seconds').focus()
    set('50')
    describeAs('Second')
    expect(document.activeElement).toBe(timeoutOf('Execute SQL Task Name'))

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
    set('60')
    expect(fields()).toContain('60')
    expect(document.querySelector('.ssis-editor-modal')!.textContent).toContain('Native View')
    clickButton(document.body, 'Native View')
    expect(timeoutOf('Command Timeout Seconds').value).toBe('60')
    expect(timeoutOf('Execute SQL Task Name').value).toBe('Exec SQL')
  })

  it('says that a deleted task is gone, and applies after the deletion is undone, from another tab of the designer too', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!, source = properties.liveSource(liveSourceKeyForPackage(packageId))!
    act(() => { controller.editSelected!('sql-1') })
    act(() => { setInputValue(timeoutOf('Execute SQL Task Name'), 'Kept') })
    act(() => { controller.deleteSelection('sql-1') })
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('no longer on the canvas')
    act(() => { controller.undo() })
    clickButton(document.body, 'Keep Editing')
    clickButton(document.body, 'Event Handlers')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(source.labelOf({ kind: 'executable', packageId, executableId: 'sql-1', executableName: '' })).toBe('Kept')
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
})

describe('a form that waits for an answer', () => {
  const editor = (executable: SsisExecutableDto, live: { item: SsisExecutableDto }, more: Partial<SsisEditorModalProps> = {}, onApply = vi.fn()) => createElement(SsisEditorModal, {
    target: { kind: 'executable', executable, current: () => ({ executable: live.item }), onApply }, packageId: 'pkg-1', connections: [], onClose: vi.fn(), ...more
  } as SsisEditorModalProps)

  it('stays while an Expression Editor is open from it, and takes the expression', async () => {
    let answer!: (result: SsisExpressionEditorResult) => void
    cleanups.push(registerExpressionEditorHook(() => new Promise(resolve => { answer = resolve })))
    const opened = makeExec(), live = { item: opened }, onApply = vi.fn()
    const { host, rerender } = mount(editor(opened, live, {}, onApply))
    const press = () => act(() => { host.querySelector<HTMLButtonElement>('.ssis-ed-fx-btn')!.click() })
    const timeOut = () => host.querySelector<HTMLInputElement>('input[aria-label="Command Timeout Seconds"]')!.value

    press()
    live.item = { ...opened, objectDataXml: makeSqlXml(45) }
    rerender(editor(opened, live, {}, onApply))
    expect(timeOut()).toBe('30')
    await act(async () => { answer({ accepted: false, expression: '' }) })
    await vi.waitFor(async () => { await act(async () => {}); expect(timeOut()).toBe('45') })

    press()
    live.item = { ...opened, objectDataXml: makeSqlXml(60) }
    rerender(editor(opened, live, {}, onApply))
    await act(async () => { answer({ accepted: true, expression: '1 + 1' }) })
    // The form may be built again from the next task on.
    await act(async () => { await new Promise(resolve => setTimeout(resolve)) })
    expect(timeOut()).toBe('45')
    clickButton(host, 'Apply Changes')
    expect(onApply.mock.calls[0]![0]).toMatchObject({ propertyExpressions: [{ expression: '1 + 1' }] })
  })

  it('still says why its script did not open after the package was read again for it', async () => {
    const opened = makeExec({ id: 'script-1', kind: 'ScriptTask', creationName: 'Microsoft.ScriptTask', objectDataXml: undefined }), live = { item: opened }
    const onEditScript = async () => {
      live.item = { ...opened, description: 'Read again' }
      rerender(editor(opened, live, { onEditScript }))
      await Promise.resolve()
      throw new Error('The script is locked')
    }
    const { host, rerender } = mount(editor(opened, live, { onEditScript }))
    clickButton(host, 'Apply & Edit Script')
    await act(async () => {})
    expect(host.textContent).toContain('The script is locked')
    rerender(editor(opened, live, { onEditScript }))
    expect(host.textContent).toContain('The script is locked')
    live.item = { ...live.item, objectName: 'Changed since' }
    rerender(editor(opened, live, { onEditScript }))
    expect([...host.querySelectorAll('input')].map(field => field.value)).toContain('Changed since')
  })
})
