// @vitest-environment happy-dom
// Regression tests for Batch 13 (SSIS Studio: canvas, data flow & task editors):
// UI-130, UI-131, UI-132, UI-133, UI-147, UI-148, UI-173, UI-216, UI-244, UI-247, UI-259, UI-314, UI-321.
import { readdirSync, readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandCatalog } from '../src/shared/commands/catalog'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { SsisConnectionManagerView } from '../src/shared/ssis-studio/connections'
import type { SsisDataFlowComponentDto, SsisDataFlowInputDetailDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import { applyOleDbDestinationConfig, parseExecuteSqlConfig, parseOleDbDestinationConfig } from '../src/shared/ssis-studio/editor-codecs'
import type { SsisCanvasLayoutDto, SsisExecutableDto, SsisPackageGraphDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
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
import { buildControlFlowScene, computeAutoPositions, ControlFlowHistory, moveNodesLayoutOnly, nudgeNodesLayoutOnly, toggleContainerCollapsedLayoutOnly } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { buildDataFlowScene, DataFlowHistory, moveComponentsLayoutOnly } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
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
  broken: false,
  canDraw: true,
  lastOpts: null as null | {
    onInitialized?: () => void
    onDrawn?: () => void
    onCameraChanged?: (c: { x: number; y: number; scale: number }, w: number, h: number, u: boolean) => void
  }
}))

vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => {
  class FakeSsisCanvasEngine {
    constructor(opts: { onInitialized?: () => void; onCameraChanged?: (c: { x: number; y: number; scale: number }, w: number, h: number, u: boolean) => void }) {
      if (fakeEngineHooks.broken) throw new Error('No WebGL')
      fakeEngineHooks.lastOpts = opts
      queueMicrotask(() => {
        opts.onCameraChanged?.({ x: 0, y: 0, scale: 1 }, 960, 600, false)
        opts.onInitialized?.()
      })
    }
    isReady() { return true }
    canDraw() { return fakeEngineHooks.canDraw }
    getCamera() { return { x: 0, y: 0, scale: 1 } }
    getViewportSize() { return { width: 960, height: 600 } }
    setCamera() {}
    setRunActive() {}
    setActive() {}
    syncSurface() {}
    zoomToFit() {}
    update() {}
    updateDataFlow() {}
    redraw() {}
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
  fakeEngineHooks.broken = false
  fakeEngineHooks.canDraw = true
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

  const variableTask = (source: string) => makeExec('sql-1', 'Load Query', 'ExecuteSql', {
    objectDataXml: `<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" ${source} /></DTS:ObjectData>`
  })
  const openEditor = (executable: SsisExecutableDto, onApply: (updated: SsisExecutableDto) => void) => {
    const host = mount(createElement(ExecuteSqlEditor, { executable, packageId: 'pkg-1', connections: [], onApply, onCancel: vi.fn() }))
    return { host, apply: () => act(() => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Apply Changes')!.click() }) }
  }

  it('asks for the variable or file connection instead of dropping the query', () => {
    const onApply = vi.fn()
    const { host, apply } = openEditor(variableTask('SQLTask:SqlStatementSourceType="DirectInput" SQLTask:SqlStatementSource="SELECT 1"'), onApply)
    for (const [type, message] of [['Variable', 'Enter the variable that holds the SQL statement.'], ['FileConnection', 'Enter the file connection that holds the SQL statement.']] as const) {
      act(() => { setField(host.querySelector<HTMLSelectElement>('select[aria-label="SQL Source Type"]')!, type) })
      // Only a direct child of `.ssis-ed-field` gets the width and height of a field.
      expect(host.querySelector('.ssis-ed-field > input[aria-label="SQL Statement Source"]')).not.toBeNull()
      act(() => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].at(-1)!.click() })
      apply()
      expect(host.querySelector('.ssis-ed-field > input[aria-label="SQL Statement Source"]')).not.toBeNull()
      const field = host.querySelector<HTMLInputElement>('input[aria-label="SQL Statement Source"]')!
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(message)
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(field)
    }
    expect(onApply).not.toHaveBeenCalled()
  })

  it('still applies a task stored without a source, and one whose source is an expression', () => {
    const unchanged = vi.fn()
    openEditor(variableTask('SQLTask:SqlStatementSourceType="Variable"'), unchanged).apply()
    expect(unchanged).toHaveBeenCalledTimes(1)

    const byExpression = vi.fn(), task = variableTask('SQLTask:SqlStatementSourceType="DirectInput" SQLTask:SqlStatementSource="SELECT 1"')
    const { host, apply } = openEditor({ ...task, propertyExpressions: [{ name: 'SqlStatementSource', expression: '@[User::Name]' }] }, byExpression)
    act(() => { setField(host.querySelector<HTMLSelectElement>('select[aria-label="SQL Source Type"]')!, 'Variable') })
    apply()
    expect(byExpression).toHaveBeenCalledTimes(1)
  })
})

describe('UI-131: Script Component synchronous output checkbox keeps fixed label', () => {
  it('labels the checkbox Synchronous (input 0) even when unchecked for an asynchronous output', () => {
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

    const syncBox = host.querySelector<HTMLInputElement>('input[aria-label="Synchronous (input 0)"]')!
    expect(syncBox.checked).toBe(false)
    expect(syncBox.closest('label')?.textContent).toBe('Synchronous (input 0)')

    act(() => { syncBox.click() })
    expect(syncBox.checked).toBe(true)
    expect(syncBox.closest('label')?.textContent).toBe('Synchronous (input 0)')
  })
})

describe('UI-132: Fit to view wraps large auto-layouts and fits oversized diagrams', () => {
  it('wraps 25 unconnected Control Flow tasks into multiple rows that fit comfortably inside a 1440x720 view', () => {
    const tasks = Array.from({ length: 25 }, (_, i) => makeExec(`t-${i}`, `Task ${i + 1}`))
    const sizes = new Map(tasks.map(t => [t.id, { width: 228, height: 64 }]))
    const { positions } = computeAutoPositions(tasks, [], sizes)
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

  const noLayout = { nodes: {}, annotations: [] }
  type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  const overlaps = (cards: readonly Box[]) => cards.flatMap((a, i) => cards.slice(i + 1).filter(b => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height)).length
  /** The cards a line runs through without starting or ending there. */
  const crossed = (cards: readonly (Box & { readonly id: string })[], samples: readonly { readonly x: number; readonly y: number }[], ends: readonly string[]) =>
    cards.filter(card => !ends.includes(card.id) && samples.some(p => p.x > card.x + 1 && p.x < card.x + card.width - 1 && p.y > card.y + 1 && p.y < card.y + card.height - 1)).map(card => card.id)
  const link = (from: SsisExecutableDto, to: SsisExecutableDto): SsisPrecedenceConstraintDto => ({ id: `${from.id}>${to.id}`, dtsId: '', refId: `${from.id}>${to.id}`, objectName: '', fromRefId: from.refId, toRefId: to.refId, value: 'Success', evalOp: 'Constraint', logicalAnd: true, disabled: false })
  const path = (from: SsisDataFlowComponentDto, to: SsisDataFlowComponentDto): SsisDataFlowPathDto => ({ id: `${from.id}>${to.id}`, refId: `${from.id}>${to.id}`, name: '', startId: `${from.id}-out`, endId: `${to.id}-in`, sourceComponentId: from.id, targetComponentId: to.id, sourceOutputId: `${from.id}-out`, sourceOutputName: 'Output 0', targetInputId: `${to.id}-in`, targetInputName: 'Input 0', isErrorOutput: false, carriedLineageIds: [] })
  const execs = (count: number, name = 'T') => Array.from({ length: count }, (_, i) => makeExec(`${name}${i}`, `${name}${i}`))
  const comps = (count: number, name = 'C') => Array.from({ length: count }, (_, i) => makeDfComp(`${name}${i}`, `${name}${i}`, 'Transform', 'DerivedColumn'))
  const chains = execs(24), fan = execs(14, 'F')
  const chainLinks = chains.flatMap((task, i) => i % 3 < 2 ? [link(task, chains[i + 1]!)] : [])
  const fanLinks = fan.slice(1, 13).flatMap(task => [link(fan[0]!, task), link(task, fan[13]!)])

  it.each([
    ['eight chains of three', chains, chainLinks, 0],
    ['a fan of twelve', fan, fanLinks, 0],
    ['eight chains beside loose tasks', [...chains, ...execs(20, 'L')], chainLinks, 20],
    ['a fan beside loose tasks', [...execs(15, 'L'), ...fan], fanLinks, 15]
  ])('keeps the layers of connected tasks whole: %s', (_name, tasks, links, loose) => {
    const scene = buildControlFlowScene(tasks, links, noLayout, 'Package')
    expect(overlaps(scene.nodes)).toBe(0)
    for (const line of scene.constraints) expect(crossed(scene.nodes, line.samples, [line.fromId, line.toId]), line.id).toEqual([])
    const linked = scene.nodes.filter(node => !node.id.startsWith('L')), alone = scene.nodes.filter(node => node.id.startsWith('L'))
    expect(new Set(linked.map(node => node.y)).size).toBe(3)
    expect(alone).toHaveLength(loose)
    for (const node of alone) expect(node.y).toBeGreaterThan(Math.max(...linked.map(other => other.y + other.height)))
    // The same package always looks the same.
    expect(buildControlFlowScene(tasks, links, noLayout, 'Package').nodes).toEqual(scene.nodes)
  })

  it('keeps the layers of connected components whole beside loose ones', () => {
    const [source, ...targets] = comps(13), rows = comps(24, 'R')
    const paths = [...targets.map(target => path(source!, target)), ...rows.flatMap((comp, i) => i % 3 < 2 ? [path(comp, rows[i + 1]!)] : [])]
    const scene = buildDataFlowScene([...comps(20, 'L'), source!, ...targets, ...rows], paths, noLayout)
    expect(scene.wrapped).toBe(true)
    expect(overlaps(scene.components)).toBe(0)
    for (const line of scene.paths) expect(crossed(scene.components, line.samples, [line.path.sourceComponentId, line.path.targetComponentId]).filter(id => id.startsWith('L')), line.id).toEqual([])
    const linked = scene.components.filter(comp => !comp.id.startsWith('L'))
    expect(new Set(linked.map(comp => comp.x)).size).toBe(3)
    for (const comp of scene.components.filter(comp => comp.id.startsWith('L'))) expect(comp.y).toBeGreaterThan(Math.max(...linked.map(other => other.y + other.height)))
  })

  it('leaves an arranged diagram alone: one saved position keeps the others in their single row or column', () => {
    const tasks = execs(12), scene = buildControlFlowScene(tasks, [], { nodes: { [tasks[0]!.refId]: { x: 900, y: 700, width: 228, height: 64 } }, annotations: [] }, 'Package')
    expect(scene.wrappedScopes.size).toBe(0)
    expect(new Set(scene.nodes.slice(1).map(node => node.y)).size).toBe(1)
    const components = comps(16), flow = buildDataFlowScene(components, [], { nodes: { [components[0]!.refId]: { x: 900, y: 700, width: 246, height: 56 } }, annotations: [] })
    expect(flow.wrapped).toBe(false)
    expect(new Set(flow.components.slice(1).map(comp => comp.x)).size).toBe(1)
  })

  it('keeps the rest of a wrapped block in place when one of its items is moved', () => {
    const tasks = execs(12), before = buildControlFlowScene(tasks, [], noLayout, 'Package')
    const after = buildControlFlowScene(tasks, [], moveNodesLayoutOnly(tasks, [], noLayout, new Set(['T0']), 0, -20), 'Package')
    expect(after.nodes.slice(1).map(({ x, y }) => ({ x, y }))).toEqual(before.nodes.slice(1).map(({ x, y }) => ({ x, y })))
    const boxes = tasks.map((task, i) => i ? task : { ...task, kind: 'Sequence' as const, isContainer: true }), open = buildControlFlowScene(boxes, [], noLayout, 'Package')
    const collapsed = buildControlFlowScene(boxes, [], toggleContainerCollapsedLayoutOnly(boxes, [], noLayout, 'T0'), 'Package')
    expect(open.wrappedScopes.size).toBe(1)
    expect(collapsed.nodes.slice(1).map(({ x, y }) => ({ x, y }))).toEqual(open.nodes.slice(1).map(({ x, y }) => ({ x, y })))
    const components = comps(16), flow = buildDataFlowScene(components, [], noLayout)
    const moved = buildDataFlowScene(components, [], moveComponentsLayoutOnly(components, [], noLayout, new Set(['C0']), 0, -20))
    expect(moved.components.slice(1).map(({ x, y }) => ({ x, y }))).toEqual(flow.components.slice(1).map(({ x, y }) => ({ x, y })))
  })

  const seeded = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const directions = [[8, 0], [0, 8], [-8, 0], [0, -8]] as const

  it('keeps the other containers of a wrapped package in place while a task in one of them is nudged', () => {
    const boxes = ['Extract', 'Stage', 'Load', 'Publish'].map(name => makeExec(name, name, 'Sequence', { isContainer: true, executables: execs(2, `${name}T`).map(task => ({ ...task, refId: `Package\\${name}\\${task.id}` })) }))
    const before = buildControlFlowScene(boxes, [], noLayout, 'Package')
    expect(before.wrappedScopes.has(null)).toBe(true)
    for (const [dx, dy] of directions.slice(2)) {
      let layout: SsisCanvasLayoutDto = noLayout
      for (let press = 0; press < 5; press++) {
        layout = nudgeNodesLayoutOnly(boxes, [], layout, new Set(['PublishT0']), dx, dy)
        const after = buildControlFlowScene(boxes, [], layout, 'Package')
        for (const node of before.nodes.filter(({ id }) => !id.startsWith('Publish'))) expect(after.nodeById.get(node.id), `${node.id} after ${press + 1} presses`).toMatchObject({ x: node.x, y: node.y })
      }
    }
    expect(noLayout.nodes).toEqual({})
  })

  it('moves a node of a wrapped package as if every node had been saved where it is drawn', () => {
    let wrapped = 0
    for (let seed = 1; seed <= 60; seed++) {
      const random = seeded(seed), upTo = (n: number) => Math.floor(random() * n)
      const linksIn = (list: readonly SsisExecutableDto[]) => [...new Map(Array.from({ length: upTo(6) }, () => [upTo(list.length), upTo(list.length)] as const).filter(([a, b]) => a < b).map(([a, b]) => [`${a}>${b}`, link(list[a]!, list[b]!)])).values()]
      const tasks = execs(3 + upTo(18)).map(task => {
        if (random() > 0.3) return task
        const executables = execs(1 + upTo(13), `${task.id}K`).map(child => ({ ...child, refId: `${task.refId}\\${child.id}` }))
        return { ...task, kind: 'Sequence' as const, isContainer: true, executables, precedenceConstraints: linksIn(executables) }
      }), links = linksIn(tasks)
      // Some have been arranged in part.
      const nodes = seed % 3 ? {} : Object.fromEntries(tasks.filter(() => random() < 0.3).map(task => [task.refId, { x: upTo(2000), y: upTo(1200), width: 228, height: 64 }]))
      const draw = (layout: SsisCanvasLayoutDto) => buildControlFlowScene(tasks, links, layout, 'Package')
      const places = (scene: ReturnType<typeof draw>) => scene.nodes.map(({ id, x, y }) => [id, x, y])
      const first = draw({ ...noLayout, nodes }), moving = new Set([first.nodes[upTo(first.nodes.length)]!.id])
      const asDrawn = { ...nodes, ...Object.fromEntries(first.nodes.filter(node => first.wrappedScopes.has(node.parentId)).map(({ executable, x, y, width, height, parentId }) => {
        const shift = (parentId && first.shifts.get(parentId)) || { x: 0, y: 0 }
        return [executable.refId, { x: x - shift.x, y: y - shift.y, width, height }]
      })) }
      if (first.wrappedScopes.size > 0) wrapped++
      expect(places(draw({ ...noLayout, nodes: asDrawn }))).toEqual(places(first))
      for (const [dx, dy] of directions) {
        let layout: SsisCanvasLayoutDto = { ...noLayout, nodes }, saved: SsisCanvasLayoutDto = { ...noLayout, nodes: asDrawn }
        for (let press = 0; press < 8; press++) {
          layout = nudgeNodesLayoutOnly(tasks, links, layout, moving, dx, dy)
          saved = nudgeNodesLayoutOnly(tasks, links, saved, moving, dx, dy)
          // In a package arranged in part, the row without positions goes on following the size of a container in it.
          const follows = seed % 3 ? 0 : 8 * (press + 1), expected = draw(saved)
          const off = draw(layout).nodes.filter(({ id, x, y }) => Math.max(Math.abs(x - expected.nodeById.get(id)!.x), Math.abs(y - expected.nodeById.get(id)!.y)) > follows)
          expect(off.map(({ id }) => id), `package ${seed}, ${[...moving]} by ${dx},${dy}, press ${press + 1}`).toEqual([])
        }
      }
    }
    expect(wrapped).toBeGreaterThan(30)
  })

  it('moves a component of a wrapped Data Flow as if every component had been saved where it is drawn', () => {
    let wrapped = 0
    for (let seed = 1; seed <= 60; seed++) {
      const random = seeded(seed), upTo = (n: number) => Math.floor(random() * n)
      const list = comps(6 + upTo(20)), paths = list.slice(1).flatMap((comp, i) => random() < 0.3 ? [path(list[upTo(i + 1)]!, comp)] : [])
      const nodes = seed % 3 ? {} : Object.fromEntries(list.filter(() => random() < 0.3).map(comp => [comp.refId, { x: upTo(2000), y: upTo(1200), width: 246, height: 56 }]))
      const draw = (layout: SsisCanvasLayoutDto) => buildDataFlowScene(list, paths, layout)
      const places = (scene: ReturnType<typeof draw>) => scene.components.map(({ id, x, y }) => [id, x, y])
      const first = draw({ ...noLayout, nodes }), moving = new Set([list[upTo(list.length)]!.id])
      const asDrawn = first.wrapped ? Object.fromEntries(first.components.map(({ refId, x, y }) => [refId, { x, y, width: 246, height: 56 }])) : nodes
      if (first.wrapped) wrapped++
      for (const [dx, dy] of directions) {
        let layout: SsisCanvasLayoutDto = { ...noLayout, nodes }, saved: SsisCanvasLayoutDto = { ...noLayout, nodes: asDrawn }
        for (let press = 0; press < 8; press++) {
          layout = moveComponentsLayoutOnly(list, paths, layout, moving, dx, dy)
          saved = moveComponentsLayoutOnly(list, paths, saved, moving, dx, dy)
          expect(places(draw(layout)), `flow ${seed}, ${[...moving]} by ${dx},${dy}, press ${press + 1}`).toEqual(places(draw(saved)))
        }
        // The first press takes nothing else along: a component only gives way to one that comes too close.
        const one = draw(moveComponentsLayoutOnly(list, paths, { ...noLayout, nodes }, moving, dx, -2))
        if (first.wrapped && dx === 0) expect(places(one).filter(([id], i) => !moving.has(id as string) && places(first)[i]!.join() !== places(one)[i]!.join())).toEqual([])
      }
    }
    expect(wrapped).toBeGreaterThan(20)
  })

  it('leaves what is around a wrapped block in place when a container in it collapses', () => {
    const box = (name: string, inner: readonly SsisExecutableDto[]) => makeExec(name, name, 'Sequence', { isContainer: true, executables: inner.map(task => ({ ...task, refId: `Package\\${name}\\${task.id}` })) })
    const boxes = [box('T0', [box('T0K0', execs(2, 'A')), ...execs(1, 'B')]), box('T1', execs(2, 'C')), box('T2', execs(2, 'D')), box('T3', execs(2, 'E'))]
    const before = buildControlFlowScene(boxes, [], noLayout, 'Package')
    expect(before.wrappedScopes.has(null)).toBe(true)
    const after = buildControlFlowScene(boxes, [], toggleContainerCollapsedLayoutOnly(boxes, [], noLayout, 'T0K0'), 'Package')
    for (const id of ['T0', 'T1', 'T2', 'T3']) expect(after.nodeById.get(id), id).toMatchObject({ x: before.nodeById.get(id)!.x, y: before.nodeById.get(id)!.y })
  })

  it('gives a large block about the shape of a view', () => {
    for (const { width, height } of [
      ...[60, 500].map(count => buildControlFlowScene(execs(count), [], noLayout, 'Package').bounds),
      ...[60, 300].map(count => buildDataFlowScene(comps(count), [], noLayout).bounds)
    ]) {
      expect(width / height).toBeGreaterThan(1.2)
      expect(width / height).toBeLessThan(2.2)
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

  it.each([true, false])('auto-maps only known OLE DB destination names (metadata present: %s)', available => {
    const externalMetadataColumns = available ? [{ id: 'key', refId: 'external-key', name: 'CustomerId', dataType: 'i4' }] : []
    const component = makeDfComp('dest', 'Dest', 'Destination', 'OleDbDestination', {
      inputDetails: [{ id: 'dest-in', refId: 'dest-in', name: 'Input', inputColumns: [], externalMetadataColumns }]
    })
    const upstreamColumns = ['Unrelated', 'customerID'].map(name => ({
      name, lineageId: 'from-' + name, formattedType: 'DT_I4', componentId: 'src', componentName: 'Source',
      originComponentId: 'src', originComponentName: 'Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    }))
    const onApply = vi.fn()
    const host = mount(createElement(OleDbEditor, { component, upstreamColumns, connections: [], onApply, onCancel: vi.fn() }))
    const click = (name: string) => act(() => { [...host.querySelectorAll('button')].find(button => button.textContent?.includes(name))!.click() })
    click('Column Mappings')
    click('Auto-Map by Name')
    expect(host.textContent).toContain(available ? 'Mapped 1 of 2' : 'Mapped 0 of 2')
    click('Apply')
    const saved = onApply.mock.lastCall![0] as SsisDataFlowComponentDto
    const input = saved.inputDetails![0]!
    expect(input.inputColumns).toHaveLength(available ? 1 : 0)
    if (available) expect(input.inputColumns[0]).toMatchObject({ lineageId: 'from-customerID', externalMetadataColumnId: 'external-key' })
    expect(input.externalMetadataColumns.map(col => col.name)).toEqual(available ? ['CustomerId'] : [])
  })

  it('auto-maps only known unique pairs, respects exact case and refuses stale destination metadata', () => {
    const externalMetadataColumns = ['ID', 'id', 'Account', 'Code', 'Cost', 'COST'].map((name, index) => ({ id: 'ext-' + index, name }))
    const upstreamColumns = ['id', 'ID', 'Account', 'Account', 'CODE', 'Code', 'cost'].map((name, index) => ({
      name, lineageId: 'col-' + index, formattedType: 'DT_I4', componentId: 'src', componentName: 'Source',
      originComponentId: 'src', originComponentName: 'Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    }))
    const inputColumns = upstreamColumns.slice(0, 1).map(({ name, lineageId }, index) => ({
      name, lineageId, id: 'saved-' + index, refId: 'saved-' + index, externalMetadataColumnId: 'ext-' + (1 - index)
    }))
    const component = makeDfComp('dest', 'Dest', 'Destination', 'OleDbDestination', {
      inputDetails: [{ id: 'dest-in', refId: 'dest-in', name: 'Input', inputColumns, externalMetadataColumns }]
    })
    const onApply = vi.fn()
    const host = mount(createElement(OleDbEditor, { component, upstreamColumns, connections: [], onApply, onCancel: vi.fn() }))
    const button = (name: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.includes(name))!
    const click = (name: string) => act(() => { button(name).click() })
    const target = host.querySelector<HTMLInputElement>('input[placeholder="[dw].[FactSales]"]')!
    act(() => { setField(target, 'AnotherTable') })
    click('Column Mappings')
    expect(button('Auto-Map by Name').disabled).toBe(true)
    click('Connection & Fast Load')
    act(() => { setField(host.querySelector<HTMLInputElement>('input[placeholder="[dw].[FactSales]"]')!, '') })
    click('Column Mappings')
    click('Auto-Map by Name')
    expect(host.textContent).toContain('Mapped 3 of 7')
    click('Apply')
    const saved = onApply.mock.lastCall![0] as SsisDataFlowComponentDto
    const inputs = saved.inputDetails![0]!.inputColumns
    expect(inputs[0]!.refId).toBe('saved-0')
    expect(new Set(inputs.map(col => col.refId)).size).toBe(3)
    expect(inputs.map(col => col.cachedName)).toEqual(['id', 'ID', 'Code'])
    expect(inputs.map(col => [col.lineageId, col.externalMetadataColumnId])).toEqual([
      ['col-0', 'ext-1'], ['col-1', 'ext-0'], ['col-5', 'ext-3']
    ])
  })

  const autoMapDestination = (upstream: readonly [string, string][], input: SsisDataFlowInputDetailDto, count: number) => {
    const component = makeDfComp('dest', 'Dest', 'Destination', 'OleDbDestination', { inputDetails: [input] })
    const upstreamColumns = upstream.map(([lineageId, name]) => ({
      name, lineageId, formattedType: 'DT_I4', componentId: 'src', componentName: 'Source',
      originComponentId: 'src', originComponentName: 'Source', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    }))
    const onApply = vi.fn()
    const host = mount(createElement(OleDbEditor, { component, upstreamColumns, connections: [], onApply, onCancel: vi.fn() }))
    const click = (name: string) => act(() => { [...host.querySelectorAll('button')].find(button => button.textContent?.includes(name))!.click() })
    click('Column Mappings')
    click('Auto-Map by Name')
    expect(host.textContent).toContain(`Mapped ${count} of ${upstream.length}`)
    click('Apply')
    return (onApply.mock.lastCall![0] as SsisDataFlowComponentDto).inputDetails![0]!
  }

  it.each([false, true])('reserves the saved input reference even after a case-only rename (new column first: %s)', reverse => {
    const existing = 'dest-in.Columns[id]'
    const upstream: [string, string][] = [['A', 'ID'], ['B', 'id']]
    if (reverse) upstream.reverse()
    const input = autoMapDestination(upstream, {
      id: 'dest-in', name: 'Input',
      inputColumns: [{ id: existing, refId: existing, lineageId: 'A', cachedName: 'id', name: 'id', externalMetadataColumnId: 'ext-lower' }],
      externalMetadataColumns: [{ id: 'ext-lower', name: 'id' }, { id: 'ext-upper', name: 'ID' }]
    }, 2)
    expect(input.inputColumns.find(col => col.lineageId === 'A')).toMatchObject({
      id: existing, refId: existing, cachedName: 'ID', externalMetadataColumnId: 'ext-upper'
    })
    expect(input.inputColumns.find(col => col.lineageId === 'B')).toMatchObject({
      id: 'dest-in.Columns[id_1]', refId: 'dest-in.Columns[id_1]', cachedName: 'id', externalMetadataColumnId: 'ext-lower'
    })
  })

  it('skips destination references that alias another column ID ignoring case', () => {
    const externalMetadataColumns = [
      { name: 'ID', id: 'first', refId: 'dest-in.ExternalColumns[ID]' },
      { name: 'id', id: 'second', refId: 'dest-in.ExternalColumns[id]' },
      { name: 'Code', refId: 'other' }, { name: 'Unrelated', id: 'OTHER' },
      { name: 'Safe', id: 'safe', refId: 'safe' }
    ]
    const input = autoMapDestination([['A', 'ID'], ['B', 'id'], ['C', 'Code'], ['D', 'Safe']], {
      id: 'dest-in', name: 'Input', inputColumns: [], externalMetadataColumns
    }, 1)
    expect(input.inputColumns).toMatchObject([{ lineageId: 'D', externalMetadataColumnId: 'safe' }])
    expect(input.externalMetadataColumns).toEqual(externalMetadataColumns)
  })

  it('keeps imported metadata and mapping IDs after zero matches, even with stale or case-only references', () => {
    const externalMetadataColumns = [
      { id: '1', refId: 'dest-in.ExternalColumns[ID]', name: 'ID', dataType: 'i4' },
      { id: '2', refId: 'dest-in.ExternalColumns[Code]', name: 'First' },
      { id: '3', refId: 'dest-in.ExternalColumns[code]', name: 'Second' }
    ]
    const ids = ['id', 'Code', 'code', 'CODE', 'Missing'].map(name => `dest-in.ExternalColumns[${name}]`)
    const input = autoMapDestination([['A', 'Unrelated']], {
      id: 'dest-in', name: 'Input', externalMetadataColumns,
      inputColumns: ids.map((externalMetadataColumnId, i) => ({ name: 'Source' + i, lineageId: 'line-' + i, externalMetadataColumnId }))
    }, 0)
    expect(input.externalMetadataColumns).toEqual(externalMetadataColumns)
    expect(input.inputColumns.map(col => col.externalMetadataColumnId)).toEqual(ids)
    const component = makeDfComp('dest', 'Dest', 'Destination', 'OleDbDestination', { inputDetails: [input] })
    const config = parseOleDbDestinationConfig(component)
    expect(config.mappings.map(m => m.externalColumnName)).toEqual(['ID', 'First', 'Second', 'CODE', 'Missing'])

    // A manually entered name has no external reference yet.
    const manual = applyOleDbDestinationConfig(component, {
      ...config, mappings: [{ ...config.mappings[0]!, externalColumnId: '', externalColumnName: 'Manual' }]
    }).inputDetails![0]!
    expect(manual.externalMetadataColumns.at(-1)).toMatchObject({ refId: 'dest-in.ExternalColumns[Manual]', name: 'Manual' })
    expect(manual.inputColumns[0]?.externalMetadataColumnId).toBe('dest-in.ExternalColumns[Manual]')
  })

  it('allocates distinct input references before the saved column and between new columns', () => {
    const existing = 'dest-in.Columns[id]'
    const input = autoMapDestination([['B', 'ID'], ['A', 'id'], ['C', 'Cost'], ['D', 'cost']], {
      id: 'dest-in', name: 'Input',
      inputColumns: [{ id: existing, refId: existing, lineageId: 'A', cachedName: 'id', name: 'id', externalMetadataColumnId: 'ext-1' }],
      externalMetadataColumns: ['ID', 'id', 'Cost', 'cost'].map((name, index) => ({ name, id: 'ext-' + index }))
    }, 4)
    expect(input.inputColumns.map(c => c.refId)).toEqual([
      'dest-in.Columns[ID_1]', existing, 'dest-in.Columns[Cost]', 'dest-in.Columns[cost_1]'
    ])
  })

  it('uses the package reference for both connection attributes when applying an OLE DB selection', () => {
    for (const role of ['Source', 'Destination'] as const) {
      const onApply = vi.fn()
      const host = mount(createElement(OleDbEditor, {
        component: makeDfComp(`ole-${role}`, `OLE ${role}`, role, `OleDb${role}`),
        upstreamColumns: [],
        connections: [{ ...dbConn, scope: 'package' }],
        onApply,
        onCancel: vi.fn()
      }))
      const ref = `Package.ConnectionManagers[${dbConn.name}]`
      const picker = host.querySelector<HTMLSelectElement>('select[aria-label$="Connection Manager"]')!
      act(() => { setField(picker, ref) })
      act(() => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Apply Changes')!.click() })
      expect(onApply.mock.calls[0]![0].connections).toEqual([
        { name: 'OleDbConnection', connectionManagerId: ref, connectionManagerRefId: ref }
      ])
    }
  })

  it('offers the stored connection by its name while another one is chosen, and gives it back as it was', () => {
    const adoConn: SsisConnectionManagerView = { ...dbConn, id: 'conn-ado', dtsId: '{ADO-1}', name: 'WarehouseAdo', kind: 'adonet', creationName: 'ADO.NET' }
    for (const [kind, name, offered] of [['FlatFile', 'FlatFileConnection', ffConn], ['OleDb', 'OleDbConnection', dbConn]] as const) for (const role of ['Source', 'Destination'] as const) {
      const onApply = vi.fn(), stored = { name, connectionManagerId: '{ADO-1}:external', connectionManagerRefId: 'Project.ConnectionManagers[WarehouseAdo]' }
      const host = mount(createElement(SsisEditorModal, {
        target: { kind: 'component', component: makeDfComp(`${kind}-${role}`, 'Load', role, `${kind}${role}`, { connections: [stored] }), upstreamColumns: [], onApply },
        packageId: 'pkg-1',
        connections: [offered, adoConn],
        onClose: vi.fn()
      }))
      const select = host.querySelector<HTMLSelectElement>('select[aria-label$="Connection Manager"]')!, texts = () => [...select.options].slice(1).map(option => option.text)
      expect(texts()).toEqual([`${offered.name} (project)`, 'WarehouseAdo (project)'])
      act(() => { setField(select, `Project.ConnectionManagers[${offered.name}]`) })
      expect(texts()).toEqual([`${offered.name} (project)`, 'WarehouseAdo (project)'])
      act(() => { setField(select, 'Project.ConnectionManagers[WarehouseAdo]') })
      expect(select.selectedOptions[0]!.text).toBe('WarehouseAdo (project)')
      act(() => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Apply Changes')!.click() })
      expect(onApply.mock.calls[0]![0].connections).toEqual([stored])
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

    const exprInput = host.querySelector<HTMLInputElement>('input[aria-label="Derived Column Expression"]')!
    expect(exprInput.title).toBe('ISNULL(GrossAmount) ? 0 : GrossAmount * 0.95')
    expect(exprInput.closest('td')?.classList.contains('ssis-ed-dc-expr-col')).toBe(true)

    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toContain('.ssis-ed-dc-table .ssis-ed-dc-expr-col { width: 100%; }')
  })
})

describe('UI-244: Canvas engine preload and the first drawing', () => {
  it('preloads and synchronously caches the canvas engine module', async () => {
    expect(getLoadedCanvasEngine()).toBeUndefined()
    preloadCanvasEngine()
    const loaded = await loadCanvasEngine()
    expect(getLoadedCanvasEngine()).toBe(loaded)
    const shellSrc = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(shellSrc).toContain('preloadCanvasEngine()')
  })

  const themeSnap = { active: darkTheme }
  const canvasView = (active = true) => createElement(WorkbenchProvider, {
    workbench: {
      platform: 'win32',
      theme: { getSnapshot: () => themeSnap, subscribe: () => () => {} },
      gestures: { matches: () => false },
      menuTargets: { register: () => ({ dispose: () => {} }) }
    } as unknown as Workbench,
    children: createElement(ControlFlowCanvasView, {
      packageId: 'pkg-cam',
      active,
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
  })
  const engineMounted = () => act(async () => { await loadCanvasEngine(); await Promise.resolve() })
  const undrawn = (host: HTMLElement) => host.querySelector('.ssis-canvas-shell')!.hasAttribute('data-undrawn')

  it('shows the canvas, the minimap and the zoom buttons together with the first drawing', async () => {
    const host = mount(canvasView())
    expect(undrawn(host)).toBe(true)
    await engineMounted()
    expect(undrawn(host)).toBe(true)
    act(() => { fakeEngineHooks.lastOpts!.onDrawn!() })
    expect(undrawn(host)).toBe(false)
    // Hidden, not removed: their boxes decide where the first fit puts the diagram.
    const rule = readFileSync('src/renderer/src/styles.css', 'utf8').split('\n').find(line => line.startsWith('.ssis-canvas-shell[data-undrawn]'))!
    expect(rule).toMatch(/\{ visibility: hidden; \}$/)
    for (const part of ['.ssis-canvas-hud-bl', '.ssis-minimap', '.ssis-canvas-empty-hint', '.ssis-canvas-surface > canvas']) expect(rule).toContain(part)
  })

  it('has the zoom figure of the drawing before the browser paints it', async () => {
    const host = mount(canvasView())
    await engineMounted()
    const figure = host.querySelector('.ssis-hud-zoom-pct')!
    expect(figure.textContent).toBe('100%')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    cleanups.push(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
    fakeEngineHooks.lastOpts!.onCameraChanged!({ x: 0, y: 0, scale: 0.45 }, 960, 600, false)
    fakeEngineHooks.lastOpts!.onDrawn!()
    // Microtasks run at the end of the frame's callback, before its paint.
    await Promise.resolve()
    expect([undrawn(host), figure.textContent]).toEqual([false, '45%'])
  })

  it('never leaves the canvas hidden when no drawing comes', async () => {
    fakeEngineHooks.canDraw = false
    const waiting = mount(canvasView())
    await engineMounted()
    expect(undrawn(waiting)).toBe(false)

    fakeEngineHooks.canDraw = true
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })
    const silent = mount(canvasView())
    await engineMounted()
    expect(undrawn(silent)).toBe(true)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(undrawn(silent)).toBe(false)
  })

  it('shows Retry when the engine cannot start, whether or not its module is loaded already', async () => {
    fakeEngineHooks.broken = true
    const first = mount(canvasView())
    await engineMounted()
    expect(getLoadedCanvasEngine()).toBeDefined()
    const second = mount(canvasView())
    for (const host of [first, second]) {
      expect(host.querySelector('.ssis-canvas-fallback')?.textContent).toContain('Retry')
      expect(undrawn(host)).toBe(false)
    }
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

    const toggle = [...sqlModal.querySelectorAll('button')].find(button => button.textContent === 'Properties Grid')!
    act(() => { toggle.click() })
    expect(toggle.textContent).toBe('Editor View')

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

  it('calls it the Windows SSIS editor in every message', () => {
    const files = ['src/main', 'src/shared/ssis-studio', 'src/renderer/src/ssis-studio', 'src/renderer/src/help', 'backend/Varia.SsisHost', 'backend/Varia.SsisRemoteHost', 'backend/Varia.Backend/SsisStudio']
      .flatMap(folder => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => /\.(tsx?|cs)$/.test(name) && !/(^|[\\/])(bin|obj)[\\/]/.test(name)).map(name => `${folder}/${name}`))
    expect(files.length).toBeGreaterThan(100)
    const found = files.flatMap(file => readFileSync(file, 'utf8').split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line) && (/native (Windows )?(SSIS|WinForms|Windows (dialog|editor))/i.test(line) || /(^|[^.\w])WinForms(?![\w.;/])/.test(line))).map(line => `${file}: ${line.trim()}`))
    expect(found).toEqual([])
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
  it('gives every tone the color of its card', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const palette = ssisThemeColors(darkTheme)
    for (const [tone, color, key] of [
      ['accent', palette.accent, 'focusBorder'],
      ['blue', palette.blue, 'charts.blue'],
      ['purple', palette.purple, 'charts.purple'],
      ['teal', palette.teal, 'charts.green'],
      ['warning', palette.warning, 'warningForeground'],
      ['success', palette.success, 'successForeground']
    ] as const) {
      expect(css).toContain(`.ssis-toolbox-ic.tone-${tone} { color: var(--varia-${key.replace('.', '-')}); }`)
      expect(color).toBe(darkTheme.colors[key])
    }
  })
})
