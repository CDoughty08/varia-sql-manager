// @vitest-environment happy-dom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SsisDataFlowComponentDto, SsisDataFlowGraphDto } from '../src/shared/ssis-studio/dataflow'
import type { SsisExecutableDto, SsisNodeGeometryDto, SsisPackageGraphDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import { serializeExecuteSqlConfig, parseExecuteSqlConfig } from '../src/shared/ssis-studio/editor-codecs'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import DialogFooter from '../src/renderer/src/kit/DialogFooter'
import { getSsisCanvasController } from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { replaceConstraintInScope, type GraphScopeState } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { replaceDataFlowComponent, type DataFlowModelState } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import DataFlowView from '../src/renderer/src/ssis-studio/canvas/DataFlowView'
import PackageDesignerTab from '../src/renderer/src/ssis-studio/canvas/PackageDesignerTab'
import type { SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'
import {
  componentEditorSignature,
  constraintEditorSignature,
  executableEditorSignature
} from '../src/renderer/src/ssis-studio/editors/editor-sync'
import { ColumnLineageStore } from '../src/renderer/src/ssis-studio/properties/column-lineage-store'
import {
  liveSourceKeyForDataFlow,
  liveSourceKeyForPackage,
  SsisPropertiesStore
} from '../src/renderer/src/ssis-studio/properties/properties-store'
import {
  findConstraintAnywhereByDtsId,
  findExecutableAnywhereByDtsId,
  updateEventHandlerScopeInModel
} from '../src/renderer/src/ssis-studio/properties/package-live-source'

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

describe('editor-sync signatures & replaceConstraintInScope', () => {
  it('detects editable field changes while ignoring container child collections and attribute key order', () => {
    const base = makeExec({
      isContainer: true,
      kind: 'ForLoop',
      creationName: 'STOCK:FORLOOP',
      attributes: { b: '2', a: '1' }
    })
    const reorderedAttrs = { ...base, attributes: { a: '1', b: '2' } }
    const withChildAdded = { ...base, executables: [makeExec({ id: 'child-1', objectName: 'Child' })] }
    const changedTimeout = makeExec({ objectDataXml: makeSqlXml(45) })

    expect(executableEditorSignature(base)).toBe(executableEditorSignature(reorderedAttrs))
    expect(executableEditorSignature(base)).toBe(executableEditorSignature(withChildAdded))
    expect(executableEditorSignature(makeExec())).not.toBe(executableEditorSignature(changedTimeout))
  })

  it('detects constraint and Data Flow component field changes while ignoring constraint endpoint RefId renames', () => {
    const pc = makeConstraint()
    expect(constraintEditorSignature(pc)).not.toBe(constraintEditorSignature({ ...pc, value: 'Failure' }))
    expect(constraintEditorSignature(pc)).toBe(constraintEditorSignature({
      ...pc,
      refId: 'Package\\Container.PrecedenceConstraints[Constraint]',
      fromRefId: 'Package\\RenamedFrom',
      toRefId: 'Package\\RenamedTo'
    }))

    const comp = makeOleDbSource()
    expect(componentEditorSignature(comp)).not.toBe(componentEditorSignature({
      ...comp,
      properties: comp.properties!.map(p => p.name === 'CommandTimeout' ? { ...p, value: '45' } : p)
    }))
  })

  it('replaceConstraintInScope returns state unchanged when deleted and preserves live endpoint RefIds', () => {
    const pc = makeConstraint()
    const scope: GraphScopeState = {
      executables: [],
      precedenceConstraints: [pc],
      layout: { nodes: {}, annotations: [] }
    }
    // Deleted constraint returns exact same state reference (no-op)
    expect(replaceConstraintInScope(scope, { ...pc, id: 'missing-pc', value: 'Failure' })).toBe(scope)

    // Existing constraint whose endpoints were renamed preserves live fromRefId/toRefId/refId
    const renamedScope: GraphScopeState = {
      ...scope,
      precedenceConstraints: [{ ...pc, fromRefId: 'Package\\RenamedFrom', toRefId: 'Package\\RenamedTo' }]
    }
    const next = replaceConstraintInScope(renamedScope, { ...pc, value: 'Completion' })
    expect(next.precedenceConstraints[0]!.value).toBe('Completion')
    expect(next.precedenceConstraints[0]!.fromRefId).toBe('Package\\RenamedFrom')
    expect(next.precedenceConstraints[0]!.toRefId).toBe('Package\\RenamedTo')
  })

  it('replaceDataFlowComponent rebases stale nested RefIds after parent task rename or external component rename', () => {
    const liveComp = makeOleDbSource({
      id: 'Package\\LoadRenamed\\OLE DB Source',
      refId: 'Package\\LoadRenamed\\OLE DB Source',
      name: 'OLE DB Source',
      outputs: [{ id: 'Package\\LoadRenamed\\OLE DB Source.Outputs[Out]', refId: 'Package\\LoadRenamed\\OLE DB Source.Outputs[Out]', name: 'Output', isErrorOut: false, columnCount: 0 }],
      connections: [{ id: 'Package\\LoadRenamed\\OLE DB Source.Connections[OleDbConnection]', refId: 'Package\\LoadRenamed\\OLE DB Source.Connections[OleDbConnection]', name: 'OleDbConnection' }],
      properties: [{ name: 'Expr', value: '#{Package\\LoadRenamed\\Upstream.Outputs[Out].Columns[Id]}' }]
    })
    const liveState: DataFlowModelState = {
      components: [liveComp],
      paths: [{
        id: 'path-1',
        refId: 'Package\\LoadRenamed.Paths[Out]',
        name: 'Out',
        startId: 'Package\\LoadRenamed\\OLE DB Source.Outputs[Out]',
        endId: 'Package\\LoadRenamed\\Dest.Inputs[In]',
        sourceComponentId: 'Package\\LoadRenamed\\OLE DB Source',
        sourceOutputId: 'Package\\LoadRenamed\\OLE DB Source.Outputs[Out]',
        sourceOutputName: 'Output',
        targetComponentId: 'Package\\LoadRenamed\\Dest',
        targetInputId: 'Package\\LoadRenamed\\Dest.Inputs[In]',
        targetInputName: 'Input',
        isErrorOutput: false,
        carriedLineageIds: []
      }],
      layout: { nodes: { 'Package\\LoadRenamed\\OLE DB Source': { x: 10, y: 20, width: 200, height: 60 } }, annotations: [] }
    }
    // Stale editor snapshot from before Package\Load was renamed to Package\LoadRenamed
    const staleEdited = makeOleDbSource({
      id: 'Package\\LoadRenamed\\OLE DB Source',
      refId: 'Package\\Load\\OLE DB Source',
      name: 'OLE DB Source Edited',
      outputs: [{ id: 'Package\\Load\\OLE DB Source.Outputs[Out]', refId: 'Package\\Load\\OLE DB Source.Outputs[Out]', name: 'Output', isErrorOut: false, columnCount: 0 }],
      connections: [{ id: 'Package\\Load\\OLE DB Source.Connections[OleDbConnection]', refId: 'Package\\Load\\OLE DB Source.Connections[OleDbConnection]', name: 'OleDbConnection' }],
      properties: [{ name: 'Expr', value: '#{Package\\Load\\Upstream.Outputs[Out].Columns[Id]}' }]
    })
    const next = replaceDataFlowComponent(liveState, staleEdited)
    const updated = next.components[0]!
    expect(updated.refId).toBe('Package\\LoadRenamed\\OLE DB Source Edited')
    expect(updated.outputs[0]!.id).toBe('Package\\LoadRenamed\\OLE DB Source Edited.Outputs[Out]')
    expect(updated.outputs[0]!.refId).toBe('Package\\LoadRenamed\\OLE DB Source Edited.Outputs[Out]')
    expect(updated.connections![0]!.refId).toBe('Package\\LoadRenamed\\OLE DB Source Edited.Connections[OleDbConnection]')
    expect(updated.properties![0]!.value).toBe('#{Package\\LoadRenamed\\Upstream.Outputs[Out].Columns[Id]}')
    expect(next.paths[0]!.startId).toBe('Package\\LoadRenamed\\OLE DB Source Edited.Outputs[Out]')
    expect(next.paths[0]!.sourceOutputId).toBe('Package\\LoadRenamed\\OLE DB Source Edited.Outputs[Out]')

    // Case-only external rename (Package\load -> Package\Load) also rebases nested RefIds
    const caseLive = makeOleDbSource({
      id: 'Package\\Load\\OLE DB Source',
      refId: 'Package\\Load\\OLE DB Source',
      name: 'OLE DB Source',
      outputs: [{ id: 'Package\\Load\\OLE DB Source.Outputs[Out]', refId: 'Package\\Load\\OLE DB Source.Outputs[Out]', name: 'Output', isErrorOut: false, columnCount: 0 }]
    })
    const caseStale = makeOleDbSource({
      id: 'Package\\Load\\OLE DB Source',
      refId: 'Package\\load\\OLE DB Source',
      name: 'OLE DB Source',
      outputs: [{ id: 'Package\\load\\OLE DB Source.Outputs[Out]', refId: 'Package\\load\\OLE DB Source.Outputs[Out]', name: 'Output', isErrorOut: false, columnCount: 0 }]
    })
    const caseNext = replaceDataFlowComponent({
      components: [caseLive],
      paths: [],
      layout: { nodes: {}, annotations: [] }
    }, caseStale)
    expect(caseNext.components[0]!.outputs[0]!.refId).toBe('Package\\Load\\OLE DB Source.Outputs[Out]')
  })
})

describe('DialogFooter alternate confirmation action', () => {
  it('renders alternate button alongside discard and keep, focusing keep', () => {
    const onDiscard = vi.fn()
    const onAlternate = vi.fn()
    const onKeep = vi.fn()
    const { host } = mount(createElement(DialogFooter, {
      confirm: {
        message: 'Changed elsewhere.',
        discardLabel: 'Overwrite',
        alternate: { label: 'Reload', onChoose: onAlternate },
        keepLabel: 'Keep Editing',
        onDiscard,
        onKeep
      }
    }))

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(b => b.textContent)).toEqual(['Overwrite', 'Reload', 'Keep Editing'])
    expect(document.activeElement).toBe(buttons[2])
    act(() => { buttons[1]!.click() })
    expect(onAlternate).toHaveBeenCalledTimes(1)
    expect(onDiscard).not.toHaveBeenCalled()
    expect(onKeep).not.toHaveBeenCalled()
  })
})

describe('SsisEditorModal live sync, dirty conflict handling, and deleted target refusal', () => {
  it('auto-reloads a clean editor when the task changes elsewhere without stealing focus', () => {
    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const externalInput = document.createElement('input')
    document.body.appendChild(externalInput)

    const initial = makeExec({ objectDataXml: makeSqlXml(30) })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const timeoutInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Command Timeout Seconds"]')!
    expect(timeoutInput().value).toBe('30')

    // Simulate user focusing the Properties pane in the main window
    externalInput.focus()
    expect(document.activeElement).toBe(externalInput)

    const updatedExternally = makeExec({ objectDataXml: makeSqlXml(45) })
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: updatedExternally, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    expect(timeoutInput().value).toBe('45')
    expect(document.activeElement).toBe(externalInput)
    expect(host.textContent).not.toContain('Unsaved')
    expect(host.textContent).not.toContain('Changed Elsewhere')
  })

  it('prevents silent overwrite when dirty and changed elsewhere, offering Overwrite, Reload, and Keep Editing', () => {
    const onApply = vi.fn((_updated: SsisExecutableDto) => true)
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(30) })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    // Edit only the name in the editor
    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    const timeoutInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Command Timeout Seconds"]')!
    act(() => { setInputValue(nameInput(), 'Exec SQL Renamed') })
    expect(host.textContent).toContain('Unsaved')

    // External Properties edit updates TimeOut 30 -> 45
    const external45 = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(45) })
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: external45, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    // User's typed name is preserved; editor shows Changed Elsewhere status
    expect(nameInput().value).toBe('Exec SQL Renamed')
    expect(timeoutInput().value).toBe('30')
    expect(host.textContent).toContain('Changed Elsewhere')

    // Pressing Apply Changes must NOT silently clobber TimeOut 45
    clickButton(host, 'Apply Changes')
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const alert = host.querySelector('.dialog-footer.is-confirming[role="alert"]')
    expect(alert?.textContent).toContain('changed elsewhere')
    expect(document.activeElement?.textContent).toBe('Keep Editing')

    // Keep Editing dismisses the prompt and keeps user edits
    clickButton(host, 'Keep Editing')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()
    expect(nameInput().value).toBe('Exec SQL Renamed')

    // Apply -> Reload updates editor to the latest model (TimeOut 45, original name) and clears dirty
    clickButton(host, 'Apply Changes')
    clickButton(host, 'Reload')
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(nameInput().value).toBe('Exec SQL')
    expect(timeoutInput().value).toBe('45')
    expect(host.textContent).not.toContain('Unsaved')
    expect(host.textContent).not.toContain('Changed Elsewhere')

    // Dirty again, another external edit (TimeOut 45 -> 60), Apply -> Overwrite commits and closes
    act(() => { setInputValue(nameInput(), 'Exec SQL Final') })
    const external60 = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(60) })
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: external60, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    clickButton(host, 'Apply Changes')
    expect(onApply).not.toHaveBeenCalled()
    clickButton(host, 'Overwrite')
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply.mock.calls[0]![0].objectName).toBe('Exec SQL Final')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps editor open and reports deletion when applying a deleted task or component, and recovers on restore', () => {
    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL' })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: initial, deleted: false, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput(), 'Unsaved Name') })

    // Task deleted on canvas
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: initial, deleted: true, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    expect(host.textContent).toContain('Deleted')

    // Clicking Apply Changes must NOT close or silently drop edits
    clickButton(host, 'Apply Changes')
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const alert = host.querySelector('.dialog-footer.is-confirming[role="alert"]')
    expect(alert?.textContent).toContain('was deleted from the package')

    // Keep Open dismisses the alert while keeping the editor and edits visible
    clickButton(host, 'Keep Open')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()
    expect(nameInput().value).toBe('Unsaved Name')

    // Undo restores the task -> Deleted status clears and Apply succeeds
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: initial, deleted: false, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    expect(host.textContent).not.toContain('Deleted')
    clickButton(host, 'Apply Changes')
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('refuses to close when onApply synchronously returns false (race deletion)', () => {
    const onApply = vi.fn(() => false)
    const onClose = vi.fn()
    const { host } = mount(createElement(SsisEditorModal, {
      target: { kind: 'component', component: makeOleDbSource(), upstreamColumns: [], onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    clickButton(host, 'Apply Changes')
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('was deleted from the Data Flow')

    // Close Editor button closes cleanly
    clickButton(host, 'Close Editor')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('guards ScriptTask Apply & Edit Script on external conflict and deletion', async () => {
    const onApply = vi.fn(() => true)
    const onEditScript = vi.fn(async () => {})
    const onClose = vi.fn()
    const scriptExec = makeExec({
      id: 'script-1',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: scriptExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))

    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!
    act(() => { setInputValue(nameInput, 'Script Task Edited') })

    // External change to description
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', executable: { ...scriptExec, description: 'v2' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))

    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
    })

    expect(onApply).not.toHaveBeenCalled()
    expect(onEditScript).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')

    // Confirm Overwrite applies and runs onEditScript
    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Overwrite')!
      btn.click()
      await Promise.resolve()
    })
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onEditScript).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('Full designer integration: PackageDesignerTab & DataFlowView with Properties pane', () => {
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

  it('Control Flow Execute SQL Task: clean auto-reload, dirty conflict Overwrite/Reload, and deletion guard', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!
    const pkgSource = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const execTarget = { kind: 'executable' as const, packageId, executableId: 'sql-1', executableName: 'Exec SQL' }
    const getTimeoutProp = () => pkgSource.describe(execTarget)!.find(d => d.label === 'TimeOut')!

    // 1. Open Execute SQL Task editor; change TimeOut 30 -> 45 in Properties while editor is clean
    act(() => { controller.editSelected!('sql-1') })
    const timeoutInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Command Timeout Seconds"]')!
    const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    expect(timeoutInput().value).toBe('30')

    act(() => { pkgSource.apply(execTarget, getTimeoutProp().id, '45') })
    expect(timeoutInput().value).toBe('45')

    // 2. Repro Issue #1160: edit only Name in editor, change TimeOut 45 -> 60 in Properties, press Apply Changes
    act(() => { setInputValue(nameInput(), 'Exec SQL Renamed') })
    act(() => { pkgSource.apply(execTarget, getTimeoutProp().id, '60') })
    expect(getTimeoutProp().value).toBe('60')

    clickButton(document.body, 'Apply Changes')
    // Must NOT silently revert TimeOut from 60 back to 45!
    expect(getTimeoutProp().value).toBe('60')
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')

    // Reload pulls TimeOut 60 into editor
    clickButton(document.body, 'Reload')
    expect(timeoutInput().value).toBe('60')
    expect(nameInput().value).toBe('Exec SQL')

    // Edit Name again, bump TimeOut to 75 externally, then choose Overwrite
    act(() => { setInputValue(nameInput(), 'Exec SQL Overwritten') })
    act(() => { pkgSource.apply(execTarget, getTimeoutProp().id, '75') })
    clickButton(document.body, 'Apply Changes')
    clickButton(document.body, 'Overwrite')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(pkgSource.labelOf(execTarget)).toBe('Exec SQL Overwritten')
    expect(getTimeoutProp().value).toBe('60')

    // 3. Delete task on canvas while editor is open -> Apply refuses to close and reports deletion
    act(() => { controller.editSelected!('sql-1') })
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    act(() => { controller.deleteSelection('sql-1') })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')

    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('was deleted from the package')

    // Undo restores the task -> Apply works cleanly again
    act(() => { controller.undo() })
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Deleted')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('Control Flow Precedence Constraint: live sync, conflict guard, and deleted refusal', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!
    const pkgSource = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const pcTarget = { kind: 'constraint' as const, packageId, constraintId: 'pc-1', constraintName: 'Constraint' }
    const getValueProp = () => pkgSource.describe(pcTarget)!.find(d => d.id === 'pc:value')!

    act(() => { controller.editSelected!(undefined, 'pc-1') })
    const valueSelect = () => document.querySelector<HTMLSelectElement>('select[aria-label="Constraint Outcome Value"]')!
    expect(valueSelect().value).toBe('Success')

    // Clean external change in Properties reloads the open editor
    act(() => { pkgSource.apply(pcTarget, getValueProp().id, 'Failure') })
    expect(valueSelect().value).toBe('Failure')

    // Dirty edit + external change triggers conflict on Apply
    act(() => { setInputValue(valueSelect(), 'Completion') })
    act(() => { pkgSource.apply(pcTarget, getValueProp().id, 'Success') })
    clickButton(document.body, 'Apply Changes')
    expect(getValueProp().value).toBe('Success')
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('precedence constraint changed elsewhere')

    // Deleting constraint while conflict prompt is open transitions to deleted alert
    act(() => { controller.deleteSelection(undefined, 'pc-1') })
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('precedence constraint was deleted from the package')
  })

  it('Data Flow Component: clean auto-reload, dirty conflict Overwrite/Reload, and deletion guard', async () => {
    const { properties, changeDfProps } = await mountDesigner('Data Flow')
    const controller = getSsisCanvasController()!
    const dfSourceLive = properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!
    const compTarget = { kind: 'dfComponent' as const, packageId, taskId: flowId, componentId: 'comp-src', componentName: 'OLE DB Source' }
    const getTimeoutProp = () => dfSourceLive.describe(compTarget)!.find(d => d.label === 'CommandTimeout')!

    // 1. Open OLE DB Source editor; update CommandTimeout 30 -> 45 in Properties while clean
    act(() => { controller.editSelected!('comp-src') })
    const timeoutInput = () => document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Timeout"]')!
    const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!
    expect(timeoutInput().value).toBe('30')

    act(() => { dfSourceLive.apply(compTarget, getTimeoutProp().id, '45') })
    expect(timeoutInput().value).toBe('45')

    // 2. Dirty name edit + Properties changes CommandTimeout 45 -> 60 -> Apply shows conflict
    act(() => { setInputValue(nameInput(), 'Source Renamed') })
    act(() => { dfSourceLive.apply(compTarget, getTimeoutProp().id, '60') })
    clickButton(document.body, 'Apply Changes')
    expect(getTimeoutProp().value).toBe('60')
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('component changed elsewhere')

    // Reload brings CommandTimeout 60 into editor
    clickButton(document.body, 'Reload')
    expect(timeoutInput().value).toBe('60')
    expect(nameInput().value).toBe('OLE DB Source')

    // Dirty name edit + external bump to 90 + Overwrite commits and closes
    act(() => { setInputValue(nameInput(), 'Source Overwritten') })
    act(() => { dfSourceLive.apply(compTarget, getTimeoutProp().id, '90') })
    clickButton(document.body, 'Apply Changes')
    clickButton(document.body, 'Overwrite')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(dfSourceLive.labelOf(compTarget)).toBe('Source Overwritten')
    expect(getTimeoutProp().value).toBe('60')

    // 3. Delete component on canvas while editor is open -> Apply refuses and reports deletion
    act(() => { controller.editSelected!('comp-src') })
    act(() => { controller.deleteSelection('comp-src') })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('component was deleted from the Data Flow')

    // Undo restores component; then deleting parent Data Flow Task also marks component deleted
    act(() => { controller.undo() })
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Deleted')
    changeDfProps({ dataFlowTasks: [] })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')
    clickButton(document.body, 'Apply Changes')
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('component was deleted from the Data Flow')
  })

  it('Control Flow: switching sub-tab to Event Handlers while task editor is open still applies cleanly', async () => {
    const { properties } = await mountDesigner('Control Flow')
    const controller = getSsisCanvasController()!
    const pkgSource = properties.liveSource(liveSourceKeyForPackage(packageId))!
    const execTarget = { kind: 'executable' as const, packageId, executableId: 'sql-1', executableName: 'Exec SQL' }

    act(() => { controller.editSelected!('sql-1') })
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput, 'Exec SQL Across Subtab') })

    // Switch designer sub-tab away from Control Flow while modal is open
    clickButton(document.body, 'Event Handlers')
    clickButton(document.body, 'Apply Changes')

    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(pkgSource.labelOf(execTarget)).toBe('Exec SQL Across Subtab')
  })

  it('Data Flow: renaming parent Data Flow Task remaps open component editor ID and preserves nested RefIds on Overwrite', async () => {
    const refIdSource = makeOleDbSource({
      id: `${flowRef}\\OLE DB Source`,
      refId: `${flowRef}\\OLE DB Source`,
      name: 'OLE DB Source',
      outputs: [{ id: `${flowRef}\\OLE DB Source.Outputs[Out]`, refId: `${flowRef}\\OLE DB Source.Outputs[Out]`, name: 'Output', isErrorOut: false, columnCount: 0 }]
    })
    const refGraph: SsisDataFlowGraphDto = {
      ...dfGraph,
      components: [refIdSource],
      paths: [{
        id: 'path-1',
        refId: `${flowRef}.Paths[Out]`,
        name: 'Out',
        startId: `${flowRef}\\OLE DB Source.Outputs[Out]`,
        endId: `${flowRef}\\Dest.Inputs[In]`,
        sourceComponentId: `${flowRef}\\OLE DB Source`,
        sourceOutputId: `${flowRef}\\OLE DB Source.Outputs[Out]`,
        sourceOutputName: '',
        targetComponentId: `${flowRef}\\Dest`,
        targetInputId: `${flowRef}\\Dest.Inputs[In]`,
        targetInputName: 'Input',
        isErrorOutput: false,
        carriedLineageIds: []
      }],
      taskLayout: { nodes: { [refIdSource.refId]: saved(60, 80) }, annotations: [] }
    }
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    const snapshot = {
      workspace: { kind: 'standalone', name: 'Nightly.dtsx', displayLocation: 'Nightly.dtsx', trusted: true, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } },
      packageReloadSeqByPackage: {} as Record<string, number>,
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
    const listeners = new Set<() => void>()
    const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
    const constant = (value: unknown) => ({ getSnapshot: () => value, subscribe: () => () => {} })
    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore()
    let pendingReloadResolve: ((g: SsisDataFlowGraphDto) => void) | null = null
    let loadCalls = 0
    const studio: Record<string, unknown> = {
      getSnapshot: () => snapshot,
      subscribe,
      loadDataFlow: () => {
        loadCalls += 1
        if (loadCalls === 1) return Promise.resolve(refGraph)
        return new Promise<SsisDataFlowGraphDto>(resolve => { pendingReloadResolve = resolve })
      },
      registerActiveDocumentSaveHandler: () => () => {},
      registerDirtyDocument: () => ({ dispose() {} })
    }
    const workbench = {
      platform: 'win32',
      commands: { execute: vi.fn() },
      notifications: { notify: vi.fn(), dismissByKey: vi.fn(), dropActions: vi.fn() },
      theme: constant({ active: { type: 'dark', colors: new Proxy({}, { get: () => '#888888' }) } }),
      connections: constant([]),
      settings: constant({ values: {} }),
      gestures: { ...constant({}), onGesture: () => () => {}, matches: () => false },
      menuTargets: { register: () => {} },
      ssisPanes: { ...constant({}), location: () => 'grid' },
      ssisDocuments: { properties, columnLineage },
      ssisStudio: new Proxy(studio, { get: (target, key) => key in target ? target[key as string] : vi.fn().mockResolvedValue(undefined) })
    } as unknown as Workbench

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    let tasks = [dfTask]
    const render = () => act(() => root.render(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(DataFlowView, {
        packageGraph: pkgGraph,
        dataFlowTasks: tasks,
        activeTaskId: flowId,
        onSelectTask: vi.fn(),
        getAuthoritativeSidecar: () => pkgGraph.layout,
        onSidecarLayoutUpdated: vi.fn()
      })
    })))
    render()
    await act(async () => {})
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(engines.some(e => e.items.length === 1)).toBe(true)
    })

    const controller = getSsisCanvasController()!
    act(() => { controller.editSelected!(refIdSource.id) })
    const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!
    act(() => { setInputValue(nameInput(), 'Source Local Edit') })

    // Rename parent Data Flow Task from Package\Load -> Package\LoadRenamed while editor is dirty
    tasks = [{ ...dfTask, objectName: 'LoadRenamed', refId: 'Package\\LoadRenamed' }]
    render()
    await act(async () => {})

    // Must NOT mark component as Deleted and must NOT wipe dirty user edit
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Deleted')
    expect(nameInput().value).toBe('Source Local Edit')

    // Apply -> Changed Elsewhere -> Overwrite must keep valid Package\LoadRenamed\... RefIds on component & paths
    clickButton(document, 'Apply Changes')
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')
    clickButton(document, 'Overwrite')
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    const dfSource = properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!
    const renamedCompTarget = { kind: 'dfComponent' as const, packageId, taskId: flowId, componentId: 'Package\\LoadRenamed\\OLE DB Source', componentName: 'Source Local Edit' }
    expect(dfSource.labelOf(renamedCompTarget)).toBe('Source Local Edit')
    const pathProps = dfSource.describe({ kind: 'dfPath', packageId, taskId: flowId, pathId: 'path-1', pathName: 'Out' })
    expect(pathProps?.find(p => p.id === 'dfPath:start')?.value).toBe('Package\\LoadRenamed\\Source Local Edit.Outputs[Out]')

    // External reload via packageReloadSeq must NOT be aborted when dataFlowTasks gets a new array reference mid-flight
    snapshot.packageReloadSeqByPackage = { [packageId]: 1 }
    act(() => { for (const fn of listeners) fn() })
    await act(async () => {})
    expect(pendingReloadResolve).toBeTruthy()
    // Re-render with a fresh dataFlowTasks array while loadDataFlow is still in flight
    tasks = [...tasks]
    render()
    await act(async () => {})
    const reloadedComp = makeOleDbSource({
      id: 'Package\\LoadRenamed\\Reloaded Src',
      refId: 'Package\\LoadRenamed\\Reloaded Src',
      name: 'Reloaded Src'
    })
    await act(async () => {
      pendingReloadResolve!({
        ...refGraph,
        taskRefId: 'Package\\LoadRenamed',
        components: [reloadedComp],
        paths: [],
        taskLayout: { nodes: { [reloadedComp.refId]: saved(60, 80) }, annotations: [] }
      })
      await Promise.resolve()
    })
    const liveAfterReload = properties.liveSource(liveSourceKeyForDataFlow(packageId, flowId))!
    expect(liveAfterReload.labelOf({ kind: 'dfComponent', packageId, taskId: flowId, componentId: reloadedComp.id, componentName: 'Reloaded Src' })).toBe('Reloaded Src')
  })

  it('Control Flow: re-opening an already-open dirty task or precedence constraint preserves unsaved edits', async () => {
    await mountDesigner('Control Flow')
    const cfController = getSsisCanvasController()!
    act(() => { cfController.editSelected!(sqlTask.id) })
    const taskName = () => document.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(taskName(), 'Unsaved SQL Edit') })
    // Re-open the exact same task while dirty -> draft must NOT be wiped
    act(() => { cfController.editSelected!(sqlTask.id) })
    expect(taskName().value).toBe('Unsaved SQL Edit')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Unsaved')

    // Switch to precedence constraint, make dirty edit, re-open same constraint -> draft must NOT be wiped
    act(() => { cfController.editSelected!(undefined, pc1.id) })
    const pcName = () => document.querySelector<HTMLInputElement>('input[aria-label="Precedence Constraint Name"]')!
    act(() => { setInputValue(pcName(), 'Unsaved Constraint Edit') })
    act(() => { cfController.editSelected!(undefined, pc1.id) })
    expect(pcName().value).toBe('Unsaved Constraint Edit')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Unsaved')
  })

  it('Data Flow: re-opening an already-open dirty component preserves unsaved edits', async () => {
    await mountDesigner('Data Flow')
    const dfController = getSsisCanvasController()!
    act(() => { dfController.editSelected!(dfSource.id) })
    const compName = () => document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!
    act(() => { setInputValue(compName(), 'Unsaved Source Edit') })
    act(() => { dfController.editSelected!(dfSource.id) })
    expect(compName().value).toBe('Unsaved Source Edit')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Unsaved')
  })
})

describe('Adversarial edge cases: edit-during-conflict, deferred script refs, error surfacing, dtsId lookup & focus', () => {
  it('clears stale pendingApply if user edits the form while the conflict prompt is open', () => {
    const onApply = vi.fn((_updated: SsisExecutableDto) => true)
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(30) })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput(), 'Step A') })

    const external45 = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(45) })
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: external45, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    clickButton(host, 'Apply Changes')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeTruthy()

    // Edit form while conflict prompt is open -> stale pendingApply clears
    act(() => { setInputValue(nameInput(), 'Step B') })
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()

    // Now Apply -> Overwrite commits the NEWEST edit ('Step B'), never stale 'Step A'
    clickButton(host, 'Apply Changes')
    clickButton(host, 'Overwrite')
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onApply.mock.calls[0]![0].objectName).toBe('Step B')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('auto-dismisses conflict prompt on external Undo and reloads latest values on Discard & Switch to Properties Grid', () => {
    const onApply = vi.fn((_updated: SsisExecutableDto) => true)
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(30) })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput(), 'Edited') })

    const external45 = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(45) })
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: external45, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    clickButton(host, 'Apply Changes')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeTruthy()

    // External Undo reverts TimeOut 45 -> 30 -> conflict prompt auto-dismisses
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()

    // External change to 45 again, then Properties Grid -> Discard & Switch loads 45 into Properties Grid
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: external45, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    clickButton(host, 'Properties Grid')
    clickButton(host, 'Discard & Switch')
    expect(host.textContent).not.toContain('Unsaved')
    const gridTimeout = host.querySelector<HTMLInputElement>('input[aria-label="TimeOut"]')
    expect(gridTimeout?.value).toBe('45')
  })

  it('invalidates pendingAction openWinForms when target is deleted before confirmation', () => {
    const onApply = vi.fn(() => true)
    const onOpenWinForms = vi.fn()
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL' })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: initial, deleted: false, onApply },
      packageId: 'pkg-1',
      connections: [],
      onOpenWinForms,
      onClose
    }))

    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput, 'Edited') })
    clickButton(host, 'Open Native SSIS Editor (WinForms)')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('Opening the native SSIS editor discards')

    // Task deleted while confirmation is shown -> switches to deleted alert, never calls onOpenWinForms
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's1', executable: initial, deleted: true, onApply },
      packageId: 'pkg-1',
      connections: [],
      onOpenWinForms,
      onClose
    }))
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('was deleted from the package')
    expect(onOpenWinForms).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('defers ScriptTask externalized reference disk write until conflict check passes or Overwrite is confirmed', async () => {
    const updateScriptManifestReferences = vi.fn(async () => ({ ok: true }))
    const inspectScriptTarget = vi.fn(async () => ({
      ok: true,
      value: {
        externalized: true,
        isLinked: false,
        isShared: false,
        isVisualBasic: false,
        initialized: false,
        sourcePath: 'scripts/Pkg/ScriptTask',
        tier: 'tierA',
        packages: [],
        sharedLibraries: [],
        files: ['ScriptMain.cs']
      }
    }))
    ;(window as unknown as { varia?: unknown }).varia = {
      ssisStudio: { inspectScriptTarget, updateScriptManifestReferences }
    }
    cleanups.push(() => { delete (window as unknown as { varia?: unknown }).varia })

    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const scriptExec = makeExec({
      id: 'script-1',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-script', executable: scriptExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    await act(async () => { await Promise.resolve() })

    // Switch to References tab and add a NuGet package (sets refsDirty = true)
    clickButton(host, 'References')
    const pkgIdInput = host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!
    const pkgVerInput = host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!
    act(() => {
      setInputValue(pkgIdInput, 'Newtonsoft.Json')
      setInputValue(pkgVerInput, '13.0.3')
    })
    clickButton(host, 'Add')

    // External change occurs on Script Task
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-script', executable: { ...scriptExec, description: 'v2' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    // Clicking Apply must NOT write varia.script.json while conflicted!
    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
      btn.click()
      await Promise.resolve()
    })
    expect(updateScriptManifestReferences).not.toHaveBeenCalled()
    expect(onApply).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')

    // Confirming Overwrite writes refs and commits cleanly
    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Overwrite')!
      btn.click()
      await Promise.resolve()
    })
    expect(updateScriptManifestReferences).toHaveBeenCalledTimes(1)
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps ScriptTaskEditor mounted and surfaces onEditScript errors on both normal and Overwrite paths', async () => {
    const onClose = vi.fn()
    let currentExec = makeExec({
      id: 'script-2',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    let rerenderFn!: (el: ReturnType<typeof createElement>) => void
    const onEditScript = vi.fn(async () => { throw new Error('Save failed before opening script') })
    const onApply = vi.fn((updated: SsisExecutableDto) => {
      currentExec = updated
      rerenderFn(createElement(SsisEditorModal, {
        target: { kind: 'executable', sessionKey: 's-script-err', executable: currentExec, onApply },
        packageId: 'pkg-1',
        connections: [],
        onEditScript,
        onClose
      }))
      return true
    })

    const mounted = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-script-err', executable: currentExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    rerenderFn = mounted.rerender

    const nameInput = mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!
    act(() => { setInputValue(nameInput, 'Script Task Renamed') })

    // Normal Apply & Edit Script failure: editor must stay mounted and show the error banner
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.textContent).toContain('Save failed before opening script')

    // Overwrite Apply & Edit Script failure: surfaces error in modal footer instead of swallowing
    act(() => { setInputValue(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!, 'Script Task Again') })
    mounted.rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-script-err', executable: { ...currentExec, description: 'v2' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
    })
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Overwrite')!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('Save failed before opening script')
  })

  it('preserves dirty edits across ID canonicalization when sessionKey stays stable and matches items by dtsId', () => {
    const onApply = vi.fn(() => true)
    const initial = makeExec({ id: 'Package\\OldName', dtsId: '{GUID-1}', objectName: 'OldName' })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 'stable-session', executable: initial, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose: vi.fn()
    }))

    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput(), 'User Draft Name') })

    // ID changes via canonicalization while sessionKey remains stable -> dirty edit must NOT be wiped!
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 'stable-session', executable: { ...initial, id: '{GUID-1}' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose: vi.fn()
    }))
    expect(nameInput().value).toBe('User Draft Name')
    expect(host.textContent).toContain('Unsaved')

    // dtsId fallback helpers match case-insensitively when id differs from dtsId
    const pc = makeConstraint({ id: 'pc-ref-key', dtsId: '{PC-GUID}' })
    const model = {
      executables: [initial],
      precedenceConstraints: [pc],
      eventHandlers: [],
      layout: { schemaVersion: 1 as const, packageName: 'Pkg', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    }
    expect(findExecutableAnywhereByDtsId(model, '{guid-1}')?.executable.id).toBe('Package\\OldName')
    expect(findConstraintAnywhereByDtsId(model, '{pc-guid}')?.constraint.id).toBe('pc-ref-key')
  })

  it('DialogFooter keeps focus on Keep Open when alternate button unmounts while focused', () => {
    const onDiscard = vi.fn()
    const onKeep = vi.fn()
    const onReload = vi.fn()
    const { host, rerender } = mount(createElement(DialogFooter, {
      confirm: {
        message: 'Changed elsewhere.',
        discardLabel: 'Overwrite',
        alternate: { label: 'Reload', onChoose: onReload },
        keepLabel: 'Keep Editing',
        onDiscard,
        onKeep
      }
    }))

    const reloadBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Reload')!
    reloadBtn.focus()
    expect(document.activeElement).toBe(reloadBtn)

    // Transition directly to deleted notice (no alternate button)
    rerender(createElement(DialogFooter, {
      confirm: {
        message: 'Deleted.',
        discardLabel: 'Close Editor',
        keepLabel: 'Keep Open',
        onDiscard,
        onKeep
      }
    }))
    expect(document.activeElement?.textContent).toBe('Keep Open')
  })

  it('does not leak selfAppliedRef after a clean failed Apply & Edit Script call', async () => {
    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const onEditScript = vi.fn(async () => { throw new Error('Open script failed') })
    const scriptExec = makeExec({
      id: 'script-leak',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-leak', executable: scriptExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))

    // Click Apply & Edit Script cleanly (unchanged DTO signature) -> onEditScript fails
    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()

    // Subsequent external edit MUST auto-reload the clean editor (never swallowed!)
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-leak', executable: { ...scriptExec, objectName: 'External Script Rename' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!
    expect(nameInput.value).toBe('External Script Rename')
  })

  it('catches concurrent external edits arriving during beforeCommit and blocks Close/Properties Grid while committing', async () => {
    let resolveRefWrite!: () => void
    const updateScriptManifestReferences = vi.fn(() => new Promise<{ ok: true }>(resolve => {
      resolveRefWrite = () => resolve({ ok: true })
    }))
    const inspectScriptTarget = vi.fn(async () => ({
      ok: true,
      value: {
        externalized: true,
        isLinked: false,
        isShared: false,
        isVisualBasic: false,
        initialized: false,
        sourcePath: 'scripts/Pkg/ScriptTask',
        tier: 'tierA',
        packages: [],
        sharedLibraries: [],
        files: ['ScriptMain.cs']
      }
    }))
    ;(window as unknown as { varia?: unknown }).varia = {
      ssisStudio: { inspectScriptTarget, updateScriptManifestReferences }
    }
    cleanups.push(() => { delete (window as unknown as { varia?: unknown }).varia })

    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const scriptExec = makeExec({
      id: 'script-race',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-race', executable: scriptExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    await act(async () => { await Promise.resolve() })

    clickButton(host, 'References')
    act(() => {
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!, 'Dapper')
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!, '2.1.35')
    })
    clickButton(host, 'Add')

    // Start Apply (beforeCommit IPC write is now in flight)
    act(() => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
      btn.click()
    })
    // Header Close and Properties Grid must be disabled/blocked while committing
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Editor"]')!
    const gridBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Properties Grid'))!
    expect(closeBtn.disabled).toBe(true)
    expect(gridBtn.disabled).toBe(true)
    act(() => {
      closeBtn.click()
      gridBtn.click()
    })
    expect(onClose).not.toHaveBeenCalled()

    // External edit arrives while beforeCommit() is still awaiting
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-race', executable: { ...scriptExec, description: 'v2-external' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    // beforeCommit resolves -> MUST surface conflict prompt instead of silently clobbering external edit!
    await act(async () => {
      resolveRefWrite()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onApply).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')
  })

  it('recovers from a transient onApply false result when a fresh non-deleted target arrives while dirty', () => {
    let allowApply = false
    const onApply = vi.fn(() => allowApply)
    const onClose = vi.fn()
    const initial = makeExec({ objectName: 'Exec SQL', objectDataXml: makeSqlXml(30) })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-transient', executable: initial, deleted: false, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))

    const nameInput = host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')!
    act(() => { setInputValue(nameInput, 'Draft Name') })

    // Transient failure (e.g. DataFlow loadDataFlow still in flight) -> shows Deleted notice
    clickButton(host, 'Apply Changes')
    expect(host.textContent).toContain('Deleted')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('was deleted')

    // Live target arrives (fresh object reference with deleted: false) -> clears stuck Deleted state
    allowApply = true
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-transient', executable: { ...initial }, deleted: false, onApply },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    expect(host.textContent).not.toContain('Deleted')
    expect(host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()

    // Retrying Apply now succeeds cleanly
    clickButton(host, 'Apply Changes')
    expect(onApply).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps ScriptTaskEditor mounted with its error banner under React.StrictMode on fast-failing Apply & Edit Script', async () => {
    const onClose = vi.fn()
    let currentExec = makeExec({
      id: 'script-strict',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    let rerenderFn!: (el: ReturnType<typeof createElement>) => void
    const onEditScript = vi.fn(async () => { throw new Error('StrictMode fast failure') })
    const onApply = vi.fn((updated: SsisExecutableDto) => {
      currentExec = updated
      rerenderFn(createElement(StrictMode, null, createElement(SsisEditorModal, {
        target: { kind: 'executable', sessionKey: 's-strict', executable: currentExec, onApply },
        packageId: 'pkg-1',
        connections: [],
        onEditScript,
        onClose
      })))
      return true
    })

    const mounted = mount(createElement(StrictMode, null, createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-strict', executable: currentExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    })))
    rerenderFn = mounted.rerender

    act(() => {
      setInputValue(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!, 'Strict Renamed')
    })

    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.textContent).toContain('StrictMode fast failure')
    expect(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')?.value).toBe('Strict Renamed')
  })

  it('calls the latest onEditScript prop after awaiting beforeCommit on Overwrite', async () => {
    let resolveRefWrite!: () => void
    const updateScriptManifestReferences = vi.fn(() => new Promise<{ ok: true }>(resolve => {
      resolveRefWrite = () => resolve({ ok: true })
    }))
    const inspectScriptTarget = vi.fn(async () => ({
      ok: true,
      value: {
        externalized: true,
        isLinked: false,
        isShared: false,
        isVisualBasic: false,
        initialized: false,
        sourcePath: 'scripts/Pkg/ScriptTask',
        tier: 'tierA',
        packages: [],
        sharedLibraries: [],
        files: ['ScriptMain.cs']
      }
    }))
    ;(window as unknown as { varia?: unknown }).varia = {
      ssisStudio: { inspectScriptTarget, updateScriptManifestReferences }
    }
    cleanups.push(() => { delete (window as unknown as { varia?: unknown }).varia })

    const onApply = vi.fn(() => true)
    const onClose = vi.fn()
    const staleEditScript = vi.fn(async () => {})
    const freshEditScript = vi.fn(async () => {})
    const scriptExec = makeExec({
      id: 'script-fresh-cb',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-fresh-cb', executable: scriptExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript: staleEditScript,
      onClose
    }))
    await act(async () => { await Promise.resolve() })

    clickButton(host, 'References')
    act(() => {
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!, 'Polly')
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!, '8.0.0')
    })
    clickButton(host, 'Add')

    // Trigger conflict, then Overwrite via Apply & Edit Script
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-fresh-cb', executable: { ...scriptExec, description: 'v2' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript: staleEditScript,
      onClose
    }))
    await act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
    })
    act(() => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Overwrite')!
      btn.click()
    })

    // While beforeCommit is awaiting, parent re-renders with a fresh onEditScript closure (e.g. after ID remap)
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-fresh-cb', executable: { ...scriptExec, id: 'script-fresh-cb-remapped', description: 'v2' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript: freshEditScript,
      onClose
    }))

    await act(async () => {
      resolveRefWrite()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(staleEditScript).not.toHaveBeenCalled()
    expect(freshEditScript).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('reloads a deleted-then-undone background Data Flow Task session so open component editor Apply succeeds', async () => {
    const pkgId = 'pkg-bg-undo'
    const dft1 = makeExec({
      id: '{DFT1-GUID}',
      dtsId: '{DFT1-GUID}',
      refId: 'Package\\DFT1',
      objectName: 'DFT1',
      creationName: 'Microsoft.Pipeline',
      executableType: 'Microsoft.Pipeline',
      kind: 'DataFlow',
      hasDataFlow: true,
      objectDataXml: undefined
    })
    const dft2 = makeExec({
      id: '{DFT2-GUID}',
      dtsId: '{DFT2-GUID}',
      refId: 'Package\\DFT2',
      objectName: 'DFT2',
      creationName: 'Microsoft.Pipeline',
      executableType: 'Microsoft.Pipeline',
      kind: 'DataFlow',
      hasDataFlow: true,
      objectDataXml: undefined
    })
    const comp1 = makeOleDbSource({ id: 'c-dft1', refId: 'Package\\DFT1\\OLE DB Source', name: 'Source 1' })
    const comp2 = makeOleDbSource({ id: 'c-dft2', refId: 'Package\\DFT2\\OLE DB Source', name: 'Source 2' })
    const layout = {
      schemaVersion: 1 as const,
      packageName: 'BgUndo',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: {},
      eventHandlers: {}
    }
    const pkgGraph: SsisPackageGraphDto = {
      packageId: pkgId,
      packageName: 'BgUndo',
      relativePath: 'BgUndo.dtsx',
      dtsId: `{${pkgId}}`,
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: {
        objectName: 'BgUndo',
        dtsId: `{${pkgId}}`,
        protectionLevel: 'DontSaveSensitive',
        delayValidation: false,
        disableEventHandlers: false,
        propertyExpressions: []
      },
      executables: [dft1, dft2],
      precedenceConstraints: [],
      eventHandlers: [],
      layout
    }
    const graph1: SsisDataFlowGraphDto = {
      packageId: pkgId,
      packageName: 'BgUndo',
      taskId: dft1.id,
      taskRefId: dft1.refId,
      taskName: dft1.objectName,
      protectionLevel: 'DontSaveSensitive',
      components: [comp1],
      paths: [],
      tracesByLineageId: {},
      diagnostics: [],
      hasCycles: false,
      cycleComponentIds: [],
      layout,
      taskLayout: { nodes: { [comp1.refId]: { x: 40, y: 40, width: 220, height: 70 } }, annotations: [] },
      fileSha256: 'a'.repeat(64)
    }
    const graph2: SsisDataFlowGraphDto = {
      packageId: pkgId,
      packageName: 'BgUndo',
      taskId: dft2.id,
      taskRefId: dft2.refId,
      taskName: dft2.objectName,
      protectionLevel: 'DontSaveSensitive',
      components: [comp2],
      paths: [],
      tracesByLineageId: {},
      diagnostics: [],
      hasCycles: false,
      cycleComponentIds: [],
      layout,
      taskLayout: { nodes: { [comp2.refId]: { x: 40, y: 40, width: 220, height: 70 } }, annotations: [] },
      fileSha256: 'a'.repeat(64)
    }
    vi.stubGlobal('ResizeObserver', class { observe() {}; disconnect() {} })
    const snapshot = {
      workspace: { kind: 'standalone', name: 'BgUndo.dtsx', displayLocation: 'BgUndo.dtsx', trusted: true, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } },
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
      connectionsByProject: { [pkgId]: [] },
      testResults: {},
      testingConnectionIds: [],
      busy: false
    }
    const subscribe = () => () => {}
    const constant = (value: unknown) => ({ getSnapshot: () => value, subscribe })
    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore()
    const loadDataFlow = vi.fn(async ({ taskId }: { taskId: string }) => taskId === dft1.id ? graph1 : graph2)
    const studio: Record<string, unknown> = {
      getSnapshot: () => snapshot,
      subscribe,
      loadDataFlow,
      registerActiveDocumentSaveHandler: () => () => {},
      registerDirtyDocument: () => ({ dispose() {} })
    }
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
    let tasks = [dft1, dft2]
    let activeTaskId = dft1.id
    const render = () => act(() => root.render(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(DataFlowView, {
        packageGraph: pkgGraph,
        dataFlowTasks: tasks,
        activeTaskId,
        onSelectTask: (id: string) => { activeTaskId = id; render() },
        getAuthoritativeSidecar: () => pkgGraph.layout,
        onSidecarLayoutUpdated: vi.fn()
      })
    })))
    render()
    await act(async () => {})
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(engines.some(e => e.items.length === 1)).toBe(true)
    })

    // Open component editor on DFT1, edit name, then switch active Data Flow to DFT2
    const controller = getSsisCanvasController()!
    act(() => { controller.editSelected!(comp1.id) })
    act(() => { setInputValue(document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!, 'Source 1 Edited') })
    activeTaskId = dft2.id
    render()
    await act(async () => {})

    // Delete DFT1 -> editor shows Deleted
    tasks = [dft2]
    render()
    await act(async () => {})
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')

    // Undo in Control Flow restores DFT1 while DFT2 stays active -> background session reloads automatically
    tasks = [dft1, dft2]
    render()
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Deleted')

    // Apply Changes succeeds cleanly against the reloaded background DFT1 session
    clickButton(document, 'Apply Changes')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('ignores settled async beforeCommit / onEditScript promises after the modal switches to another target', async () => {
    let resolveTaskARefWrite!: () => void
    const updateScriptManifestReferences = vi.fn(() => new Promise<{ ok: true }>(resolve => {
      resolveTaskARefWrite = () => resolve({ ok: true })
    }))
    const inspectScriptTarget = vi.fn(async () => ({
      ok: true,
      value: {
        externalized: true,
        isLinked: false,
        isShared: false,
        isVisualBasic: false,
        initialized: false,
        sourcePath: 'scripts/Pkg/ScriptA',
        tier: 'tierA',
        packages: [],
        sharedLibraries: [],
        files: ['ScriptMain.cs']
      }
    }))
    ;(window as unknown as { varia?: unknown }).varia = {
      ssisStudio: { inspectScriptTarget, updateScriptManifestReferences }
    }
    cleanups.push(() => { delete (window as unknown as { varia?: unknown }).varia })

    const onApplyA = vi.fn(() => true)
    const onApplyB = vi.fn(() => true)
    const onClose = vi.fn()
    const taskA = makeExec({
      id: 'script-a',
      refId: 'Package\\Script A',
      objectName: 'Script A',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined
    })
    const taskB = makeExec({
      id: 'sql-b',
      refId: 'Package\\Exec B',
      objectName: 'Exec B',
      objectDataXml: makeSqlXml(30)
    })
    const { host, rerender } = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 'sess-a', executable: taskA, onApply: onApplyA },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    await act(async () => { await Promise.resolve() })

    clickButton(host, 'References')
    act(() => {
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package ID"]')!, 'Serilog')
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="NuGet Package Version"]')!, '4.0.0')
    })
    clickButton(host, 'Add')

    // Start Apply on Task A (beforeCommit in flight)
    act(() => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
      btn.click()
    })

    // Switch open editor modal to Task B while Task A's beforeCommit is still pending
    rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 'sess-b', executable: taskB, onApply: onApplyB },
      packageId: 'pkg-1',
      connections: [],
      onClose
    }))
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')?.value).toBe('Exec B')

    // Task A's beforeCommit resolves -> MUST NOT call onApplyB, MUST NOT close Task B, and Task B remains editable
    await act(async () => {
      resolveTaskARefWrite()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onApplyA).not.toHaveBeenCalled()
    expect(onApplyB).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Execute SQL Task Name"]')?.value).toBe('Exec B')
  })

  it('updateEventHandlerScopeInModel applies postLayoutTransform when renaming an Event Handler executable', () => {
    const ehTask = makeExec({
      id: 'eh-dft',
      refId: 'Package.EventHandlers[OnError]\\Load Error',
      objectName: 'Load Error',
      kind: 'DataFlow',
      hasDataFlow: true,
      objectDataXml: undefined
    })
    const eh = {
      id: 'eh-1',
      refId: 'Package.EventHandlers[OnError]',
      dtsId: '{EH-1}',
      eventName: 'OnError',
      objectName: 'OnError',
      disabled: false,
      executables: [ehTask],
      precedenceConstraints: [],
      variables: []
    }
    const model = {
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [eh],
      layout: {
        schemaVersion: 1 as const,
        packageName: 'Pkg',
        seededFromDesignTime: false,
        controlFlow: { nodes: {}, annotations: [] },
        dataFlows: {
          'Package.EventHandlers[OnError]\\Load Error': { nodes: { c1: { x: 10, y: 20, width: 200, height: 60 } }, annotations: [] }
        },
        eventHandlers: {}
      }
    }
    const next = updateEventHandlerScopeInModel(
      model,
      { eventHandler: eh, scopeKey: eh.refId, isRoot: true },
      model.layout.dataFlows,
      scope => ({
        ...scope,
        executables: [{ ...ehTask, objectName: 'Load Error Renamed', refId: 'Package.EventHandlers[OnError]\\Load Error Renamed' }]
      }),
      sidecar => ({
        ...sidecar,
        dataFlows: {
          'Package.EventHandlers[OnError]\\Load Error Renamed': sidecar.dataFlows['Package.EventHandlers[OnError]\\Load Error']!
        }
      })
    )
    expect(next?.layout.dataFlows['Package.EventHandlers[OnError]\\Load Error Renamed']?.nodes.c1).toEqual({ x: 10, y: 20, width: 200, height: 60 })
  })

  it('preserves actionError and commitError when onEditScript triggers a model reload before failing', async () => {
    const onClose = vi.fn()
    let currentExec = makeExec({
      id: 'script-reload-err',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    let rerenderFn!: (el: ReturnType<typeof createElement>) => void
    let reloadCount = 0
    const onApply = vi.fn((updated: SsisExecutableDto) => {
      currentExec = updated
      return true
    })
    const onEditScript = vi.fn(async () => {
      // Simulate ensureScriptExternalized + reloadPackageGraph updating the task DTO mid-flight
      reloadCount += 1
      currentExec = { ...currentExec, objectDataXml: `<ScriptProject Externalized="${reloadCount}" />` }
      rerenderFn(createElement(SsisEditorModal, {
        target: { kind: 'executable', sessionKey: 's-reload-err', executable: currentExec, onApply },
        packageId: 'pkg-1',
        connections: [],
        onEditScript,
        onClose
      }))
      await Promise.resolve()
      throw new Error(`Open script failed #${reloadCount}`)
    })

    const mounted = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-reload-err', executable: currentExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    rerenderFn = mounted.rerender

    // Normal clean Apply & Edit Script -> mid-flight reload -> error must stay visible (not wiped by auto-reload)
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.textContent).toContain('Open script failed #1')

    // Overwrite Apply & Edit Script -> mid-flight reload -> commitError in footer must stay visible
    act(() => {
      setInputValue(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Name"]')!, 'Script Edited')
    })
    mounted.rerender(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-reload-err', executable: { ...currentExec, description: 'v2-ext' }, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
    })
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Overwrite')!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('Open script failed #2')
  })

  it('does not silently absorb external edits arriving during a failing onEditScript call', async () => {
    const onClose = vi.fn()
    const initial = makeExec({
      id: 'script-ext-during-open',
      refId: 'Package\\Script Task',
      objectName: 'Script Task',
      creationName: 'Microsoft.ScriptTask',
      kind: 'ScriptTask',
      objectDataXml: undefined,
      description: 'v1'
    })
    let currentExec = initial
    let rerenderFn!: (el: ReturnType<typeof createElement>) => void
    const onApply = vi.fn((updated: SsisExecutableDto) => {
      currentExec = updated
      return true
    })
    const onEditScript = vi.fn(async () => {
      // Simulate external Properties pane editing description v1 -> v2 while onEditScript is awaiting
      currentExec = { ...currentExec, description: 'v2-external' }
      rerenderFn(createElement(SsisEditorModal, {
        target: { kind: 'executable', sessionKey: 's-ext-open', executable: currentExec, onApply },
        packageId: 'pkg-1',
        connections: [],
        onEditScript,
        onClose
      }))
      await Promise.resolve()
      throw new Error('Could not launch VS Code')
    })

    const mounted = mount(createElement(SsisEditorModal, {
      target: { kind: 'executable', sessionKey: 's-ext-open', executable: currentExec, onApply },
      packageId: 'pkg-1',
      connections: [],
      onEditScript,
      onClose
    }))
    rerenderFn = mounted.rerender

    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Apply & Edit Script'))!
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.textContent).toContain('Could not launch VS Code')
    expect(mounted.host.textContent).toContain('Changed Elsewhere')

    // Clicking Apply afterwards MUST show the conflict prompt instead of silently clobbering v2-external back to v1!
    const callsBefore = onApply.mock.calls.length
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
      btn.click()
      await Promise.resolve()
    })
    expect(onApply.mock.calls.length).toBe(callsBefore)
    expect(onClose).not.toHaveBeenCalled()
    expect(mounted.host.textContent).toContain('Changed Elsewhere')
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('changed elsewhere')

    // Keep Editing must NOT destructively auto-reload the form to v2-external
    clickButton(mounted.host, 'Keep Editing')
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()
    expect(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Script Task Description"]')?.value).toBe('v1')
    expect(mounted.host.textContent).toContain('Changed Elsewhere')

    // Switching to Properties Grid clears any leaked conflict footer and loads the latest target
    await act(async () => {
      const btn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Apply')!
      btn.click()
      await Promise.resolve()
    })
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeTruthy()
    clickButton(mounted.host, 'Properties Grid')
    expect(mounted.host.querySelector('.dialog-footer.is-confirming[role="alert"]')).toBeNull()
    expect(mounted.host.querySelector<HTMLInputElement>('input[aria-label="Description"]')?.value).toBe('v2-external')
  })

  it('Data Flow: deleting a component and renaming another component to its name never hijacks the deleted editor', async () => {
    const pkgId = 'pkg-no-hijack'
    const dft = makeExec({
      id: '{DFT-HIJACK}',
      dtsId: '{DFT-HIJACK}',
      refId: 'Package\\Load',
      objectName: 'Load',
      creationName: 'Microsoft.Pipeline',
      executableType: 'Microsoft.Pipeline',
      kind: 'DataFlow',
      hasDataFlow: true,
      objectDataXml: undefined
    })
    const sourceA = makeOleDbSource({
      id: 'Package\\Load\\Source A',
      refId: 'Package\\Load\\Source A',
      name: 'Source A'
    })
    const transformB: SsisDataFlowComponentDto = {
      id: 'Package\\Load\\Transform B',
      refId: 'Package\\Load\\Transform B',
      name: 'Transform B',
      componentClassId: 'Microsoft.DerivedColumn',
      kind: 'DerivedColumn',
      role: 'Transform',
      displayLabel: 'Derived Column',
      inputs: [],
      outputs: [],
      columns: [],
      properties: []
    }
    const layout = {
      schemaVersion: 1 as const,
      packageName: 'HijackTest',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: {},
      eventHandlers: {}
    }
    const pkgGraph: SsisPackageGraphDto = {
      packageId: pkgId,
      packageName: 'HijackTest',
      relativePath: 'HijackTest.dtsx',
      dtsId: `{${pkgId}}`,
      refId: 'Package',
      protectionLevel: 'DontSaveSensitive',
      packageProperties: {
        objectName: 'HijackTest',
        dtsId: `{${pkgId}}`,
        protectionLevel: 'DontSaveSensitive',
        delayValidation: false,
        disableEventHandlers: false,
        propertyExpressions: []
      },
      executables: [dft],
      precedenceConstraints: [],
      eventHandlers: [],
      layout
    }
    const graph: SsisDataFlowGraphDto = {
      packageId: pkgId,
      packageName: 'HijackTest',
      taskId: dft.id,
      taskRefId: dft.refId,
      taskName: dft.objectName,
      protectionLevel: 'DontSaveSensitive',
      components: [sourceA, transformB],
      paths: [],
      tracesByLineageId: {},
      diagnostics: [],
      hasCycles: false,
      cycleComponentIds: [],
      layout,
      taskLayout: {
        nodes: {
          [sourceA.refId]: { x: 40, y: 40, width: 220, height: 70 },
          [transformB.refId]: { x: 320, y: 40, width: 220, height: 70 }
        },
        annotations: []
      },
      fileSha256: 'b'.repeat(64)
    }
    vi.stubGlobal('ResizeObserver', class { observe() {}; disconnect() {} })
    const snapshot = {
      workspace: { kind: 'standalone', name: 'HijackTest.dtsx', displayLocation: 'HijackTest.dtsx', trusted: true, projects: [], hostState: { supported: false, state: { status: 'unsupported', reason: 'windows-only' } } },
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
      connectionsByProject: { [pkgId]: [] },
      testResults: {},
      testingConnectionIds: [],
      busy: false
    }
    const subscribe = () => () => {}
    const constant = (value: unknown) => ({ getSnapshot: () => value, subscribe })
    const properties = new SsisPropertiesStore()
    const columnLineage = new ColumnLineageStore()
    const studio: Record<string, unknown> = {
      getSnapshot: () => snapshot,
      subscribe,
      loadDataFlow: async () => graph,
      registerActiveDocumentSaveHandler: () => () => {},
      registerDirtyDocument: () => ({ dispose() {} })
    }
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
    act(() => root.render(createElement(WorkbenchProvider, {
      workbench,
      children: createElement(DataFlowView, {
        packageGraph: pkgGraph,
        dataFlowTasks: [dft],
        activeTaskId: dft.id,
        onSelectTask: vi.fn(),
        getAuthoritativeSidecar: () => pkgGraph.layout,
        onSidecarLayoutUpdated: vi.fn()
      })
    })))
    await act(async () => {})
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(engines.some(e => e.items.length === 2)).toBe(true)
    })

    // Open Source A editor and make a dirty edit
    const controller = getSsisCanvasController()!
    act(() => { controller.editSelected!(sourceA.id) })
    act(() => { setInputValue(document.querySelector<HTMLInputElement>('input[aria-label="OLE DB Source Name"]')!, 'Source A Draft') })

    // Delete Source A on canvas -> editor must show Deleted
    act(() => { controller.deleteSelection(sourceA.id) })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')

    // Rename Transform B to "Source A" via Properties pane -> deleted editor MUST stay Deleted and never hijack Transform B!
    const dfSource = properties.liveSource(liveSourceKeyForDataFlow(pkgId, dft.id))!
    const transformTarget = { kind: 'dfComponent' as const, packageId: pkgId, taskId: dft.id, componentId: transformB.id, componentName: 'Transform B' }
    act(() => { expect(dfSource.apply(transformTarget, 'dfComp:name', 'Source A')).toBe(true) })

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Deleted')
    clickButton(document, 'Apply Changes')
    expect(document.querySelector('.dialog-footer.is-confirming[role="alert"]')?.textContent).toContain('was deleted from the Data Flow')
    // Transform B must remain a DerivedColumn (never overwritten with OleDbSource!)
    const propsAfter = dfSource.describe(transformTarget)!
    expect(propsAfter.find(p => p.id === 'dfComp:componentClassId')?.value).toBe('Microsoft.DerivedColumn')
  })
})
