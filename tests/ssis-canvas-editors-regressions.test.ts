// @vitest-environment happy-dom
// Regression tests for Batch 13 (SSIS Studio: canvas, data flow & task editors):
// UI-130, UI-131, UI-132, UI-133, UI-147, UI-148, UI-173, UI-216, UI-244, UI-247, UI-259, UI-314, UI-321.
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandCatalog } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { parseExecuteSqlConfig } from '../src/shared/ssis-studio/editor-codecs'
import type { SsisExecutableDto, SsisPackageGraphDto } from '../src/shared/ssis-studio/graph'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { CommandService } from '../src/renderer/src/core/commands'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { resolveMenu } from '../src/renderer/src/menus/resolve'
import { argsFor, targetKeys, type SsisCanvasTarget } from '../src/renderer/src/menus/targets'
import { ssisThemeColors } from '../src/renderer/src/ssis-studio/canvas/canvas-colors'
import { getLoadedCanvasEngine, loadCanvasEngine, preloadCanvasEngine, resetCanvasEngineLoaderForTests } from '../src/renderer/src/ssis-studio/canvas/canvas-engine-loader'
import { CANVAS_TOP_INSET, computeFitCamera, MIN_FIT_SCALE } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'
import { registerSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { buildSingleExecOverflowItems } from '../src/renderer/src/ssis-studio/canvas/CanvasSelectionOverflow'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import ControlFlowCanvasView from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'
import { buildControlFlowScene, computeAutoPositions, ControlFlowHistory } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { buildDataFlowScene, DataFlowHistory } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import Minimap from '../src/renderer/src/ssis-studio/canvas/Minimap'
import { PackageDesignerSessionStore } from '../src/renderer/src/ssis-studio/canvas/PackageDesignerSessionStore'
import DerivedColumnEditor from '../src/renderer/src/ssis-studio/editors/DerivedColumnEditor'
import ExecuteSqlEditor from '../src/renderer/src/ssis-studio/editors/ExecuteSqlEditor'
import FlatFileEditor from '../src/renderer/src/ssis-studio/editors/FlatFileEditor'
import GenericPropertyGrid from '../src/renderer/src/ssis-studio/editors/GenericPropertyGrid'
import OleDbEditor from '../src/renderer/src/ssis-studio/editors/OleDbEditor'
import ScriptComponentEditor from '../src/renderer/src/ssis-studio/editors/ScriptComponentEditor'
import ScriptTaskEditor from '../src/renderer/src/ssis-studio/editors/ScriptTaskEditor'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import RemoteExtensionEditorModal from '../src/renderer/src/ssis-studio/RemoteExtensionEditorModal'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'

const fakeEngineHooks = vi.hoisted(() => ({
  deferCamera: false,
  lastOpts: null as null | {
    onInitialized?: () => void
    onCameraChanged?: (c: { x: number; y: number; scale: number }, w: number, h: number, u: boolean) => void
  }
}))

vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => {
  class FakeSsisCanvasEngine {
    constructor(opts: { onInitialized?: () => void; onCameraChanged?: (c: { x: number; y: number; scale: number }, w: number, h: number, u: boolean) => void }) {
      fakeEngineHooks.lastOpts = opts
      queueMicrotask(() => {
        if (!fakeEngineHooks.deferCamera) {
          opts.onCameraChanged?.({ x: 0, y: 0, scale: 1 }, 960, 600, false)
        }
        opts.onInitialized?.()
      })
    }
    isReady() { return true }
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 960, height: 600 } }
    setCamera() {}
    setRunActive() {}
    setActive() {}
    syncSurface() {}
    zoomToFit() {}
    update() {}
    updateDataFlow() {}
    colors() {}
    dispose() {}
  }
  return { SsisCanvasEngine: FakeSsisCanvasEngine }
})

vi.mock('../src/renderer/src/ssis-studio/editors/MonacoSqlField', () => ({
  default: ({ value, onChange, ariaLabel }: { value: string; onChange: (sql: string) => void; ariaLabel: string }) =>
    createElement('textarea', {
      'aria-label': ariaLabel,
      value,
      onChange: (e: Event) => onChange((e.target as HTMLTextAreaElement).value)
    })
}))

const darkTheme = resolveBuiltin('dark')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  document.body.replaceChildren()
  fakeEngineHooks.deferCamera = false
  fakeEngineHooks.lastOpts = null
  resetCanvasEngineLoaderForTests()
})

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => { root.render(node) })
  cleanups.push(() => {
    act(() => { root.unmount() })
    host.remove()
  })
  return host
}

function setField(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  if (!(el instanceof HTMLSelectElement)) {
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
}

function makeExec(id: string, name: string, kind: SsisExecutableDto['kind'] = 'ExecuteSql', extra: Partial<SsisExecutableDto> = {}): SsisExecutableDto {
  return {
    id,
    dtsId: `{${id}}`,
    refId: `Package\\${name}`,
    objectName: name,
    creationName: kind === 'ExecuteSql'
      ? 'Microsoft.ExecuteSQLTask'
      : kind === 'DataFlow'
        ? 'Microsoft.Pipeline'
        : kind === 'ScriptTask'
          ? 'Microsoft.ScriptTask'
          : 'Microsoft.FtpTask',
    kind,
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: kind === 'DataFlow',
    dataFlowComponentCount: 0,
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    propertyExpressions: [],
    attributes: {},
    ...extra
  }
}

function makeDfComp(id: string, name: string, role: SsisDataFlowComponentDto['role'], kind: SsisDataFlowComponentDto['kind'], extra: Partial<SsisDataFlowComponentDto> = {}): SsisDataFlowComponentDto {
  return {
    id,
    refId: `Package\\DFT\\${name}`,
    name,
    componentClassId: kind,
    kind,
    role,
    displayLabel: kind,
    description: '',
    properties: [],
    connections: [],
    inputs: role === 'Source' ? [] : [{ id: `${id}-in`, refId: `Package\\DFT\\${name}.Inputs[Input 0]`, name: 'Input 0', isErrorOut: false, columnCount: 0 }],
    outputs: role === 'Destination' ? [] : [{ id: `${id}-out`, refId: `Package\\DFT\\${name}.Outputs[Output 0]`, name: 'Output 0', isErrorOut: false, columnCount: 0 }],
    columns: [],
    ...extra
  }
}

describe('UI-130: Execute SQL Task per-source-type text isolation', () => {
  it('starts Variable and FileConnection fields empty instead of copying DirectInput SQL, and restores SQL on return', () => {
    const onApply = vi.fn()
    const exec = makeExec('sql-1', 'Load Query', 'ExecuteSql', {
      objectDataXml: '<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSourceType="DirectInput" SQLTask:SqlStatementSource="SELECT OrderId, NetAmount FROM dbo.FactSales" /></DTS:ObjectData>'
    })
    const host = mount(createElement(ExecuteSqlEditor, {
      executable: exec,
      packageId: 'pkg-1',
      connections: [],
      onApply,
      onCancel: vi.fn()
    }))

    const sourceTypeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="SQL Source Type"]')!
    const sqlArea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Execute SQL T-SQL Statement"]')!
    expect(sqlArea.value).toBe('SELECT OrderId, NetAmount FROM dbo.FactSales')

    // Switch to Variable -> field starts empty, NOT the SQL query
    act(() => { setField(sourceTypeSelect, 'Variable') })
    const varInput = host.querySelector<HTMLInputElement>('input[aria-label="SQL Statement Source"]')!
    expect(varInput.value).toBe('')
    act(() => { setField(varInput, 'User::SqlQuery') })
    expect(varInput.value).toBe('User::SqlQuery')

    // Switch to FileConnection -> starts empty too
    act(() => { setField(sourceTypeSelect, 'FileConnection') })
    const fileInput = host.querySelector<HTMLInputElement>('input[aria-label="SQL Statement Source"]')!
    expect(fileInput.value).toBe('')

    // Return to DirectInput -> original SQL query comes back
    act(() => { setField(sourceTypeSelect, 'DirectInput') })
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Execute SQL T-SQL Statement"]')!.value).toBe('SELECT OrderId, NetAmount FROM dbo.FactSales')

    // Switch back to Variable -> User::SqlQuery is preserved and applied cleanly
    act(() => { setField(sourceTypeSelect, 'Variable') })
    expect(host.querySelector<HTMLInputElement>('input[aria-label="SQL Statement Source"]')!.value).toBe('User::SqlQuery')
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply Changes'))!
    act(() => { applyBtn.click() })
    expect(onApply).toHaveBeenCalledTimes(1)
    const applied = parseExecuteSqlConfig(onApply.mock.calls[0]![0].objectDataXml)
    expect(applied.sqlSourceType).toBe('Variable')
    expect(applied.sqlStatementSource).toBe('User::SqlQuery')
  })
})

describe('UI-131: Script Component synchronous output checkbox keeps fixed label', () => {
  it('labels the checkbox Synchronous (Input 0) even when unchecked for an asynchronous output', () => {
    const comp = makeDfComp('sc-1', 'Script Transform', 'Transform', 'ScriptComponent')
    const host = mount(createElement(ScriptComponentEditor, {
      component: comp,
      upstreamColumns: [],
      connections: [],
      packageId: 'pkg-1',
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))

    const ioTab = [...host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('Inputs & Outputs'))!
    act(() => { ioTab.click() })

    const addAsyncBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Add Async Output'))!
    act(() => { addAsyncBtn.click() })

    const syncBox = host.querySelector<HTMLInputElement>('input[aria-label="Synchronous Output"]')!
    expect(syncBox.checked).toBe(false)
    expect(syncBox.closest('label')?.textContent).toBe('Synchronous (Input 0)')

    act(() => { syncBox.click() })
    expect(syncBox.checked).toBe(true)
    expect(syncBox.closest('label')?.textContent).toBe('Synchronous (Input 0)')
  })
})

describe('UI-132: Fit to view wraps large auto-layouts and fits oversized diagrams', () => {
  it('wraps 25 unconnected Control Flow tasks into multiple rows that fit comfortably inside a 1440x720 view', () => {
    const tasks = Array.from({ length: 25 }, (_, i) => makeExec(`t-${i}`, `Task ${i + 1}`))
    const sizes = new Map(tasks.map(t => [t.id, { width: 228, height: 64 }]))
    const positions = computeAutoPositions(tasks, [], sizes)
    const distinctRows = new Set([...positions.values()].map(p => p.y))
    expect(distinctRows.size).toBeGreaterThanOrEqual(4)

    const scene = buildControlFlowScene(tasks, [], { nodes: {}, annotations: [] }, 'Package')
    const cam = computeFitCamera(scene.bounds, 1440, 720, { top: CANVAS_TOP_INSET })
    expect(cam.scale).toBeGreaterThan(0.5)
    for (const node of scene.nodes) {
      const left = node.x * cam.scale + cam.x
      const right = (node.x + node.width) * cam.scale + cam.x
      const top = node.y * cam.scale + cam.y
      const bottom = (node.y + node.height) * cam.scale + cam.y
      expect(left).toBeGreaterThanOrEqual(0)
      expect(right).toBeLessThanOrEqual(1440)
      expect(top).toBeGreaterThanOrEqual(CANVAS_TOP_INSET)
      expect(bottom).toBeLessThanOrEqual(720)
    }
  })

  it('wraps 16 unconnected Data Flow components into multiple columns that fit inside a 1440x720 view', () => {
    const comps = Array.from({ length: 16 }, (_, i) => makeDfComp(`c-${i}`, `Comp ${i + 1}`, 'Transform', 'DerivedColumn'))
    const scene = buildDataFlowScene(comps, [], { nodes: {}, annotations: [] })
    const distinctCols = new Set(scene.components.map(c => c.x))
    expect(distinctCols.size).toBeGreaterThanOrEqual(2)

    const cam = computeFitCamera(scene.bounds, 1440, 720, { top: CANVAS_TOP_INSET })
    expect(cam.scale).toBeGreaterThan(0.35)
    for (const comp of scene.components) {
      const top = comp.y * cam.scale + cam.y
      const bottom = (comp.y + comp.height) * cam.scale + cam.y
      expect(top).toBeGreaterThanOrEqual(CANVAS_TOP_INSET)
      expect(bottom).toBeLessThanOrEqual(720)
    }
  })

  it('scales below 20% down to MIN_FIT_SCALE when a manually placed diagram is huge', () => {
    const huge = { x: 0, y: 0, width: 10000, height: 600 }
    const cam = computeFitCamera(huge, 1440, 720, { top: CANVAS_TOP_INSET })
    expect(cam.scale).toBeLessThan(0.2)
    expect(cam.scale).toBeGreaterThanOrEqual(MIN_FIT_SCALE)
    expect(huge.x * cam.scale + cam.x).toBeGreaterThanOrEqual(0)
    expect((huge.x + huge.width) * cam.scale + cam.x).toBeLessThanOrEqual(1440)
  })
})

describe('UI-133: Flat File and OLE DB editors filter connections without wrong-kind fallback', () => {
  const baseConn = {
    projectId: 'proj-1',
    projectName: 'SalesProject',
    scope: 'project' as const,
    delayValidation: false,
    retainSameConnection: false,
    sanitizedConnectionString: '',
    hasPassword: false,
    secretSlotOwnerId: 'proj-1',
    parsedFields: {},
    propertyExpressions: []
  }
  const dbConn: SsisConnectionManagerView = {
    ...baseConn,
    id: 'conn-db',
    dtsId: '{DB-1}',
    name: 'WarehouseSql',
    kind: 'oledb',
    creationName: 'OLEDB',
    isSqlServerTarget: true
  }
  const ffConn: SsisConnectionManagerView = {
    ...baseConn,
    id: 'conn-ff',
    dtsId: '{FF-1}',
    name: 'SalesCsv',
    kind: 'flatfile',
    creationName: 'FLATFILE',
    isSqlServerTarget: false
  }

  it('Flat File Source & Destination omit database connections and keep any stored ref intact', () => {
    for (const role of ['Source', 'Destination'] as const) {
      const kind = role === 'Source' ? 'FlatFileSource' : 'FlatFileDestination'
      const comp = makeDfComp(`ff-${role}`, `FF ${role}`, role, kind)
      const host = mount(createElement(FlatFileEditor, {
        component: comp,
        upstreamColumns: [],
        connections: [dbConn],
        onApply: vi.fn(),
        onCancel: vi.fn()
      }))
      const options = [...host.querySelectorAll<HTMLOptionElement>('select option')].map(o => o.textContent)
      expect(options).toEqual(['(No Flat File connection managers)'])

      // Stored wrong-kind connection stays preserved on open
      const withStored = makeDfComp(`ff-stored-${role}`, `FF ${role}`, role, kind, {
        connections: [{ name: 'FlatFileConnection', connectionManagerRefId: 'Project.ConnectionManagers[WarehouseSql]' }]
      })
      const storedHost = mount(createElement(FlatFileEditor, {
        component: withStored,
        upstreamColumns: [],
        connections: [dbConn],
        onApply: vi.fn(),
        onCancel: vi.fn()
      }))
      const sel = storedHost.querySelector<HTMLSelectElement>('select')!
      expect(sel.value).toBe('Project.ConnectionManagers[WarehouseSql]')
    }
  })

  it('OLE DB Source & Destination omit flat file connections and keep any stored ref intact', () => {
    for (const role of ['Source', 'Destination'] as const) {
      const kind = role === 'Source' ? 'OleDbSource' : 'OleDbDestination'
      const comp = makeDfComp(`ole-${role}`, `OLE ${role}`, role, kind)
      const host = mount(createElement(OleDbEditor, {
        component: comp,
        upstreamColumns: [],
        connections: [ffConn],
        onApply: vi.fn(),
        onCancel: vi.fn()
      }))
      const sel = host.querySelector<HTMLSelectElement>(`select[aria-label="OLE DB ${role} Connection Manager"]`)!
      const options = [...sel.querySelectorAll('option')].map(o => o.textContent)
      expect(options).toEqual(['(No OLE DB connection managers)'])

      const withStored = makeDfComp(`ole-stored-${role}`, `OLE ${role}`, role, kind, {
        connections: [{ name: 'OleDbConnection', connectionManagerRefId: 'Project.ConnectionManagers[SalesCsv]' }]
      })
      const storedHost = mount(createElement(OleDbEditor, {
        component: withStored,
        upstreamColumns: [],
        connections: [ffConn],
        onApply: vi.fn(),
        onCancel: vi.fn()
      }))
      const storedSel = storedHost.querySelector<HTMLSelectElement>(`select[aria-label="OLE DB ${role} Connection Manager"]`)!
      expect(storedSel.value).toBe('Project.ConnectionManagers[SalesCsv]')
    }
  })
})

describe('UI-147: Data Flow Task card updates component count on save and spells out components', () => {
  it('updates dataFlowComponentCount in Control Flow history after saveDataFlowTask without dirtying or pushing Undo', async () => {
    const dfTask = makeExec('dft-1', 'Load Sales Data', 'DataFlow', { dataFlowComponentCount: 3 })
    const savedComponents = Array.from({ length: 6 }, (_, i) => makeDfComp(`c-${i}`, `Comp ${i}`, 'Transform', 'Sort'))
    const store = new PackageDesignerSessionStore({
      savePackageGraph: vi.fn(),
      savePackageLayout: vi.fn(),
      saveDataFlow: vi.fn(async () => ({
        saved: true,
        layoutSaved: true,
        componentCount: savedComponents.length,
        dataFlow: {
          packageId: 'pkg-1',
          packageName: 'LoadSales.dtsx',
          protectionLevel: 'DontSaveSensitive' as const,
          taskId: 'dft-1',
          taskName: 'Load Sales Data',
          taskRefId: dfTask.refId,
          components: savedComponents,
          paths: [],
          tracesByLineageId: {},
          diagnostics: [],
          hasCycles: false,
          cycleComponentIds: [],
          taskLayout: { nodes: {}, annotations: [] },
          layout: { schemaVersion: 1, packageName: 'LoadSales.dtsx', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} },
          fileSha256: 'sha-after'
        }
      })),
      registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
      markDocumentClean: vi.fn(),
      isLinking: () => false,
      afterLink: async (_id, fn) => fn()
    })

    const session = store.ensure('pkg-1', 'LoadSales.dtsx', 'proj-1')
    session.loaded = true
    session.history = new ControlFlowHistory({
      executables: [dfTask],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'LoadSales.dtsx', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    })
    session.dataFlows.set('dft-1', {
      history: new DataFlowHistory({
        components: savedComponents,
        paths: [],
        layout: { nodes: {}, annotations: [] }
      }),
      taskMeta: { taskId: 'dft-1', taskName: 'Load Sales Data', taskRefId: dfTask.refId },
      tracesByLineageId: {},
      diagnostics: [],
      selectedComponents: new Set(),
      selectedPaths: new Set(),
      activeLineageId: null,
      propagationPlan: null,
      propagationPrevCols: [],
      unsavedNewTask: false,
      fileSha256: 'sha-before'
    })

    const ok = await store.saveDataFlowTask('pkg-1', 'dft-1')
    expect(session.dfSaveError).toBe('')
    expect(ok).toBe(true)
    expect(session.history.current.executables[0]!.dataFlowComponentCount).toBe(6)
    expect(session.history.isLogicalDirty).toBe(false)
    expect(session.history.canUndo).toBe(false)

    // Verify SsisCanvasEngine spells out component/components in full rather than 'comps'
    const engSrc = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')
    expect(engSrc).not.toContain('dataFlowComponentCount} comps')
    expect(engSrc).toContain("dataFlowComponentCount === 1 ? 'component' : 'components'")
  })
})

describe('UI-148: Constraint context menu marks current outcome and offers Disable/Enable', () => {
  it('checks the current constraint outcome, offers Disable/Enable, and routes Disable to the constraint', async () => {
    const commands = new CommandService({
      state: () => contextRecord('win32', {
        activeWorkspace: 'ssis',
        ssisStudioEnabled: true,
        ssisSolutionOpen: true
      }),
      workspace: () => 'ssis'
    })
    const fakeSsisStudio = {
      getSnapshot: () => ({ workspace: { kind: 'solution', trusted: true, hostState: { supported: false } }, winFormsSession: null }),
      subscribe: () => () => {}
    }
    const disposeContrib = ssisStudioContribution({
      commands,
      ssisStudio: fakeSsisStudio as never
    })
    cleanups.push(() => disposeContrib.dispose())

    const setDisabled = vi.fn()
    const disposeCtrl = registerSsisCanvasController({
      packageId: 'pkg-1',
      undo: vi.fn(),
      redo: vi.fn(),
      save: vi.fn(),
      deleteSelection: vi.fn(),
      selectAll: vi.fn(),
      zoomFit: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      autoLayout: vi.fn(),
      renameSelected: vi.fn(),
      toggleDisable: vi.fn(),
      setDisabled,
      toggleCollapse: vi.fn(),
      setConstraintValue: vi.fn(),
      toggleConstraintLogicalAnd: vi.fn(),
      openEventHandlers: vi.fn()
    }, { activate: true })
    cleanups.push(disposeCtrl)

    const keybindings = { lookup: () => undefined }
    const baseState = contextRecord('win32', { activeWorkspace: 'ssis', ssisStudioEnabled: true, ssisSolutionOpen: true })

    const successTarget: SsisCanvasTarget = {
      kind: 'ssisCanvas',
      packageId: 'pkg-1',
      scopeKey: 'Package',
      targetKind: 'constraint',
      constraintId: 'pc-1',
      constraintValue: 'Success',
      constraintOr: false,
      disabled: false
    }
    const items = resolveMenu('ssisCanvas.context', {
      platform: 'win32',
      state: baseState,
      target: targetKeys(successTarget),
      args: argsFor(successTarget),
      commands,
      keybindings
    })
    const byId = new Map(items.flatMap(it => it.kind === 'command' ? [[it.id, it]] : []))
    expect(byId.get('ssisCanvas.constraintSuccess')?.checked).toBe(true)
    expect(byId.get('ssisCanvas.constraintFailure')?.checked).toBe(false)
    expect(byId.get('ssisCanvas.constraintCompletion')?.checked).toBe(false)
    expect(byId.has('ssisCanvas.disable')).toBe(true)
    expect(byId.has('ssisCanvas.enable')).toBe(false)

    await commands.execute('ssisCanvas.disable', argsFor(successTarget), 'menu')
    expect(setDisabled).toHaveBeenCalledWith(true, undefined, 'pc-1')

    const disabledFailureTarget: SsisCanvasTarget = {
      ...successTarget,
      constraintValue: 'Failure',
      disabled: true
    }
    const disabledItems = resolveMenu('ssisCanvas.context', {
      platform: 'win32',
      state: baseState,
      target: targetKeys(disabledFailureTarget),
      args: argsFor(disabledFailureTarget),
      commands,
      keybindings
    })
    const disabledById = new Map(disabledItems.flatMap(it => it.kind === 'command' ? [[it.id, it]] : []))
    expect(disabledById.get('ssisCanvas.constraintFailure')?.checked).toBe(true)
    expect(disabledById.get('ssisCanvas.constraintSuccess')?.checked).toBe(false)
    expect(disabledById.has('ssisCanvas.enable')).toBe(true)
    expect(disabledById.has('ssisCanvas.disable')).toBe(false)
  })
})

describe('UI-173: Package design surfaces tablist supports roving tabIndex and arrow/Home/End navigation', () => {
  it('moves selection and focus between Control Flow, Data Flow and Event Handlers with ArrowRight, ArrowLeft, Home and End', async () => {
    const packageProperties = {
      objectName: 'Tabs',
      protectionLevel: 'DontSaveSensitive' as const,
      delayValidation: false,
      disableEventHandlers: false,
      propertyExpressions: []
    }
    const graph: SsisPackageGraphDto = {
      packageId: 'pkg-tabs',
      packageName: 'Tabs.dtsx',
      relativePath: 'Tabs.dtsx',
      dtsId: '{PKG-TABS}',
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties,
      executables: [makeExec('dft-1', 'DF1', 'DataFlow')],
      precedenceConstraints: [],
      eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'Tabs.dtsx', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    }
    const studioSnap = {
      workspace: { kind: 'standalone', solutionId: 's1', name: 'Tabs', trusted: true, projects: [], hostState: { supported: false } },
      workspaces: [],
      connectionsByProject: {},
      connectionsLoading: false,
      testingConnectionIds: [],
      executionsByPackage: {},
      attachedViewersByPackage: {},
      liveViewersByPackage: {},
      executionTargets: null,
      testResults: {},
      perfByPackage: {},
      heatMapEnabledByPackage: {},
      portabilityByPackage: {},
      packageReloadSeqByPackage: {},
      dirtyDocuments: [],
      busy: false,
      extensions: [],
      extensionsLoading: false,
      extensionsError: '',
      extensionsTargetKey: '',
      winFormsSession: null,
      sharedScriptsBySolution: {},
      blueprintsBySolution: {},
      variablesByPackage: {},
      diagnosticsByPackage: {}
    }
    const themeSnap = { active: darkTheme }
    const emptyConns: readonly unknown[] = []
    const emptyPanes = {}
    const emptyLinks = new Set<string>()
    const fakeStore = {
      getSnapshot: () => studioSnap,
      subscribe: () => () => {},
      loadPackageGraph: vi.fn(async () => graph),
      refreshConnections: vi.fn(async () => {}),
      refreshPackageVariables: vi.fn(async () => {}),
      refreshProjectLibraries: vi.fn(async () => {}),
      setDirtyDocument: vi.fn(),
      packageLinks: { getSnapshot: () => emptyLinks, subscribe: () => () => {}, isLocked: () => false, refuse: () => false, after: async (_p: string, fn: () => Promise<unknown>) => fn(), whenFree: async () => {} }
    }
    const pkgStore = new PackageDesignerSessionStore({
      savePackageGraph: vi.fn(),
      savePackageLayout: vi.fn(),
      saveDataFlow: vi.fn(),
      registerDirtyDocument: vi.fn(() => ({ dispose: vi.fn() })),
      markDocumentClean: vi.fn(),
      isLinking: () => false,
      afterLink: async (_id, fn) => fn()
    })
    const pkgSession = pkgStore.ensure('pkg-tabs', 'Tabs.dtsx')
    pkgSession.loaded = true
    pkgSession.graphMeta = {
      packageName: graph.packageName,
      relativePath: graph.relativePath,
      dtsId: graph.dtsId,
      refId: graph.refId,
      protectionLevel: graph.protectionLevel,
      packageProperties
    }
    pkgSession.history = new ControlFlowHistory({
      executables: graph.executables,
      precedenceConstraints: graph.precedenceConstraints,
      eventHandlers: graph.eventHandlers,
      layout: graph.layout
    })
    const fakeWorkbench = {
      platform: 'win32',
      theme: { getSnapshot: () => themeSnap, subscribe: () => () => {} },
      connections: { getSnapshot: () => emptyConns, subscribe: () => () => {} },
      commands: { execute: vi.fn() },
      notifications: { notify: vi.fn(), dismissByKey: vi.fn() },
      gestures: { matches: () => false },
      menuTargets: { register: () => ({ dispose: () => {} }) },
      ssisStudio: fakeStore,
      ssisPanes: { getSnapshot: () => emptyPanes, subscribe: () => () => {}, location: () => 'closed' },
      ssisDocuments: {
        packages: pkgStore,
        properties: { target: null, subscribe: () => () => {}, inspect: vi.fn(), select: vi.fn(), openFor: vi.fn(), requestClose: vi.fn(), setPackageTab: vi.fn(), registerLiveSource: () => ({ dispose: () => {} }), notifyLiveSourceChanged: vi.fn(), followTarget: vi.fn() },
        columnLineage: { bind: vi.fn(), clear: vi.fn(), subscribe: () => () => {} }
      }
    } as unknown as Workbench

    const host = mount(createElement(WorkbenchProvider, {
      workbench: fakeWorkbench,
      children: createElement(PackageDesignerTab, {
        packageId: 'pkg-tabs',
        packageName: 'Tabs.dtsx',
        active: true
      })
    }))

    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    const tablist = host.querySelector<HTMLDivElement>('[role="tablist"][aria-label="Package design surfaces"]')!
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs.map(t => t.tabIndex)).toEqual([0, -1, -1])
    expect(tabs.map(t => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])

    tabs[0]!.focus()
    act(() => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    expect(tabs.map(t => t.tabIndex)).toEqual([-1, 0, -1])
    expect(tabs.map(t => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(document.activeElement).toBe(tabs[1])

    act(() => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
    expect(tabs.map(t => t.tabIndex)).toEqual([-1, -1, 0])
    expect(document.activeElement).toBe(tabs[2])

    act(() => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    expect(tabs.map(t => t.tabIndex)).toEqual([0, -1, -1])
    expect(document.activeElement).toBe(tabs[0])

    act(() => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })) })
    expect(tabs.map(t => t.tabIndex)).toEqual([-1, -1, 0])
    expect(document.activeElement).toBe(tabs[2])

    act(() => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })) })
    expect(tabs.map(t => t.tabIndex)).toEqual([0, -1, -1])
    expect(document.activeElement).toBe(tabs[0])

    // Modified shortcuts (Alt+ArrowRight, Ctrl+End) must not hijack navigation or call preventDefault
    const altRight = new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
    act(() => { tablist.dispatchEvent(altRight) })
    expect(altRight.defaultPrevented).toBe(false)
    expect(tabs.map(t => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])

    const ctrlEnd = new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true })
    act(() => { tablist.dispatchEvent(ctrlEnd) })
    expect(ctrlEnd.defaultPrevented).toBe(false)
    expect(tabs.map(t => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
  })
})

describe('UI-216: Derived Column expression column expands and exposes full tooltip', () => {
  it('assigns full-width expression column class and expression tooltip', () => {
    const comp = makeDfComp('dc-1', 'Derived Column', 'Transform', 'DerivedColumn', {
      outputDetails: [{
        id: 'dc-out-1',
        name: 'Derived Column Output',
        isErrorOut: false,
        externalMetadataColumns: [],
        outputColumns: [{
          name: 'DiscountedAmount',
          lineageId: '100',
          dataType: 'numeric',
          precision: 18,
          scale: 2,
          properties: [
            { name: 'FriendlyExpression', value: 'ISNULL(GrossAmount) ? 0 : GrossAmount * 0.95' }
          ]
        }]
      }]
    })
    const host = mount(createElement(DerivedColumnEditor, {
      component: comp,
      upstreamColumns: [],
      packageId: 'pkg-1',
      onApply: vi.fn(),
      onCancel: vi.fn()
    }))

    const exprInput = host.querySelector<HTMLInputElement>('input[aria-label="Derived column expression"]')!
    expect(exprInput.title).toBe('ISNULL(GrossAmount) ? 0 : GrossAmount * 0.95')
    expect(exprInput.closest('td')?.classList.contains('ssis-ed-dc-expr-col')).toBe(true)

    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-ed-dc-table .ssis-ed-dc-expr-col { width: 100%; }')
  })
})

describe('UI-244: Canvas engine preload and deferred minimap draw until first camera', () => {
  it('preloads and synchronously caches the canvas engine module', async () => {
    expect(getLoadedCanvasEngine()).toBeUndefined()
    preloadCanvasEngine()
    const loaded = await loadCanvasEngine()
    expect(getLoadedCanvasEngine()).toBe(loaded)
    const shellSrc = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(shellSrc).toContain('preloadCanvasEngine()')
  })

  it('keeps Minimap measurable but hidden and undrawn until ready becomes true', () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    cleanups.push(() => getContextSpy.mockRestore())

    const scene = buildControlFlowScene([makeExec('t1', 'Task 1')], [], { nodes: {}, annotations: [] }, 'Package')
    const colors = ssisThemeColors(darkTheme)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
    })

    act(() => {
      root.render(createElement(Minimap, {
        scene,
        camera: { x: 0, y: 0, scale: 1 },
        selectedNodes: new Set<string>(),
        colors,
        ready: false,
        onNavigate: vi.fn()
      }))
    })
    const wrapper = host.querySelector<HTMLDivElement>('.ssis-minimap')!
    expect(wrapper.style.visibility).toBe('hidden')
    expect(getContextSpy).not.toHaveBeenCalled()

    act(() => {
      root.render(createElement(Minimap, {
        scene,
        camera: { x: 120, y: 80, scale: 0.75 },
        selectedNodes: new Set<string>(),
        colors,
        ready: true,
        onNavigate: vi.fn()
      }))
    })
    expect(wrapper.style.visibility).toBe('')
    expect(getContextSpy).toHaveBeenCalled()
  })

  it('keeps Minimap hidden in ControlFlowCanvasView if onInitialized fires before a positive-size onCameraChanged', async () => {
    fakeEngineHooks.deferCamera = true
    const themeSnap = { active: darkTheme }
    const fakeWorkbench = {
      platform: 'win32',
      theme: { getSnapshot: () => themeSnap, subscribe: () => () => {} },
      gestures: { matches: () => false },
      menuTargets: { register: () => ({ dispose: () => {} }) }
    } as unknown as Workbench

    const host = mount(createElement(WorkbenchProvider, {
      workbench: fakeWorkbench,
      children: createElement(ControlFlowCanvasView, {
        packageId: 'pkg-cam',
        scopeKey: 'Package',
        executables: [makeExec('t1', 'Task 1')],
        precedenceConstraints: [],
        layout: { nodes: {}, annotations: [] },
        selectedNodes: new Set<string>(),
        selectedConstraints: new Set<string>(),
        interactionMode: 'select',
        showMinimap: true,
        onInteractionModeChange: vi.fn(),
        onSelectNodes: vi.fn(),
        onSelectConstraint: vi.fn(),
        onToggleContainerCollapse: vi.fn(),
        onCommitDrag: vi.fn(),
        onConnect: vi.fn(),
        onDropToolboxItem: vi.fn(),
        onDoubleClickNode: vi.fn(),
        onDoubleClickConstraint: vi.fn(),
        onViewportChanged: vi.fn()
      })
    }))

    // Let dynamic engine import and onInitialized microtask settle without a positive-size camera report
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    const minimapEl = host.querySelector<HTMLDivElement>('.ssis-minimap')!
    expect(minimapEl.style.visibility).toBe('hidden')

    // Zero-size camera report must still keep Minimap hidden
    act(() => { fakeEngineHooks.lastOpts?.onCameraChanged?.({ x: 0, y: 0, scale: 1 }, 0, 0, false) })
    expect(minimapEl.style.visibility).toBe('hidden')

    // Once the engine reports a positive-size camera, Minimap becomes visible
    act(() => { fakeEngineHooks.lastOpts?.onCameraChanged?.({ x: 60, y: 40, scale: 0.9 }, 960, 600, false) })
    expect(minimapEl.style.visibility).toBe('')
  })
})

describe('UI-247: Column Lineage shows loading state instead of empty while Data Flow loads', () => {
  it('shows Loading columns… with no visible 0 count when unread="loading"', () => {
    const html = renderToStaticMarkup(createElement(ColumnLineagePanel, {
      taskKey: 'dft-1',
      unread: 'loading',
      components: [],
      tracesByLineageId: {},
      diagnostics: [],
      activeLineageId: null,
      selectedComponentId: null,
      onSelectLineage: vi.fn(),
      onFocusComponent: vi.fn()
    }))
    expect(html).toContain('Loading columns…')
    expect(html).not.toContain('No columns in this Data Flow yet')
    expect(html).toContain('data-room="empty"')
  })
})

describe('UI-259 & UI-321: Unified Windows SSIS Editor label and removal of stale header pills', () => {
  it('omits Native Editor pill and uses Open Windows SSIS Editor… consistently across all editors, menus and dialogs', () => {
    const sqlExec = makeExec('sql-1', 'Run Query', 'ExecuteSql')
    const sqlModal = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: sqlExec, onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onOpenWinForms: vi.fn(),
      onClose: vi.fn()
    }))
    expect(sqlModal.textContent).not.toContain('Native Editor')
    expect(sqlModal.textContent).toContain('Open Windows SSIS Editor…')
    expect(sqlModal.textContent).not.toContain('Open Native SSIS Editor')

    const scriptExec = makeExec('st-1', 'Run Script', 'ScriptTask')
    const scriptHtml = renderToStaticMarkup(createElement(ScriptTaskEditor, {
      executable: scriptExec,
      packageId: 'pkg-1',
      onApply: vi.fn(),
      onCancel: vi.fn(),
      onOpenWinForms: vi.fn()
    }))
    expect(scriptHtml).toContain('Open Windows SSIS Editor…')
    expect(scriptHtml).not.toContain('Open Native WinForms')

    const genericHtml = renderToStaticMarkup(createElement(GenericPropertyGrid, {
      mode: 'executable',
      executable: makeExec('ftp-1', 'FTP', 'Other'),
      packageId: 'pkg-1',
      connections: [],
      onApply: vi.fn(),
      onCancel: vi.fn(),
      onOpenWinForms: vi.fn()
    }))
    expect(genericHtml).toContain('Open Windows SSIS Editor…')

    const overflowItems = buildSingleExecOverflowItems({
      isContainer: false,
      isControlFlow: true,
      projectTrusted: true,
      studioBusy: false,
      winFormsSupported: true,
      winFormsSessionActive: false,
      onEditExtensionProperties: vi.fn(),
      onOpenWinForms: vi.fn(),
      onSaveAsBlueprint: vi.fn(),
      onDelete: vi.fn()
    })
    expect(overflowItems.find(i => i.id === 'winforms')?.label).toBe('Open Windows SSIS Editor…')
    expect(commandCatalog['ssisCanvas.openWinFormsEditor'].title).toBe('Open Windows SSIS Editor…')
    expect(commandCatalog['ssisCanvas.openWinFormsEditor'].menus?.[0]?.title).toBe('Open Windows SSIS Editor…')

    const remoteHtml = renderToStaticMarkup(createElement(RemoteExtensionEditorModal, {
      data: {
        supported: true,
        targetId: 'remote:dev-01',
        targetLabel: 'Remote',
        isRemote: true,
        remoteWinFormsModes: ['embedded-stream'],
        inspect: {
          ok: true,
          status: 'succeeded',
          targetKind: 'task',
          targetName: 'Custom Task',
          creationName: 'Custom.Task',
          reflectionMode: 'managedDts',
          categories: ['General'],
          properties: []
        }
      },
      busy: false,
      onApply: async () => ({ ok: true, message: 'ok', diagnostics: [] }),
      onOpenNativeWinForms: vi.fn(),
      onClose: vi.fn()
    }))
    expect(remoteHtml).toContain('Open Windows SSIS Editor…')
  })

  it('UI-321: omits stale role badge from Script Component modal header so only the live role card reflects Source', () => {
    const comp = makeDfComp('sc-1', 'My Script', 'Transform', 'ScriptComponent')
    const host = mount(createElement(SsisEditorModal, {
      target: { kind: 'component', component: comp, upstreamColumns: [], onApply: vi.fn() },
      packageId: 'pkg-1',
      connections: [],
      onClose: vi.fn()
    }))

    const header = host.querySelector('.ssis-editor-header')!
    expect(header.textContent).not.toContain('Transform')
    const roleSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Script Component Pipeline Role"]')
    if (roleSelect) {
      act(() => { setField(roleSelect, 'Source') })
      expect(header.textContent).not.toContain('Transform')
    }
  })
})

describe('UI-314: Toolbox icon colours match canvas chart palette tokens', () => {
  it('uses charts-blue, charts-purple and charts-green for tone-blue, tone-purple and tone-teal', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-toolbox-ic.tone-blue { color: var(--varia-charts-blue); }')
    expect(css).toContain('.ssis-toolbox-ic.tone-purple { color: var(--varia-charts-purple); }')
    expect(css).toContain('.ssis-toolbox-ic.tone-teal { color: var(--varia-charts-green); }')
    const palette = ssisThemeColors(darkTheme)
    expect(palette.blue).toBe(darkTheme.colors['charts.blue'])
    expect(palette.purple).toBe(darkTheme.colors['charts.purple'])
    expect(palette.teal).toBe(darkTheme.colors['charts.green'])
  })
})
