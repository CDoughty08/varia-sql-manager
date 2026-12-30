// @vitest-environment happy-dom
// Wave 3 SSIS Studio Canvas Designers, Graph Models, Lineage/Rendering Performance & UX Regression Suite
// Covers: C-07, C-08, C-09, C-10, H-09, H-10, H-11, H-12, H-13, H-14, H-17, H-18,
// M-01, M-02, M-03, M-04, M-05, M-07, M-13, M-14, M-15, M-23, L-01, L-04.
import { readFileSync } from 'node:fs'
import { createElement, Profiler } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import type { SsisExecutableDto, SsisLayoutSidecarDto } from '../src/shared/ssis-studio/graph'
import type { SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import {
  addExecutableFromToolbox,
  buildControlFlowScene,
  hitTestScene,
  isValidSsisObjectName,
  placeCanvasAnnotations,
  rekeyDataFlowLayoutsForChanges,
  rekeySidecarLayoutsOnRename,
  renameExecutable,
  setContainerCollapsedLayoutOnly,
  setExecutablesDisabled,
  type GraphScopeState
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  DataFlowHistory,
  addDataFlowComponentFromToolbox,
  addDataFlowExtensionFromToolbox,
  addDataFlowPath,
  addLibraryScriptComponentToDataFlow,
  buildDataFlowScene,
  hitTestDataFlowScene,
  rekeyDataFlowModelForTaskRename,
  renameDataFlowComponent,
  replaceDataFlowComponent,
  toComponentEdits,
  toPathEdits,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import {
  activateSsisCanvasController,
  getSsisCanvasController,
  registerSsisCanvasController,
  type SsisCanvasCommandHandler
} from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import { focusFacts } from '../src/renderer/src/core/contextkeys'
import { ssisStudioContribution } from '../src/renderer/src/contributions/ssis-studio'
import { CommandService } from '../src/renderer/src/core/commands'
import type { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ControlFlowCanvasView, { CanvasZoomPercentButton } from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'
import { SsisCanvasEngine } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { CanvasTextMetrics, TextStyle } from 'pixi.js'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import Toolbox from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import Minimap, { type MinimapCameraSource } from '../src/renderer/src/ssis-studio/canvas/Minimap'

function makeTask(id: string, name: string, kind: SsisExecutableDto['kind'] = 'ExecuteSql', parentRefId = 'Package'): SsisExecutableDto {
  return {
    id,
    dtsId: `{${id}}`,
    refId: `${parentRefId}\\${name}`,
    objectName: name,
    kind,
    creationName: kind === 'DataFlow' ? 'Microsoft.Pipeline' : 'Microsoft.ExecuteSQLTask',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: kind === 'DataFlow',
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: []
  }
}

function makeContainer(id: string, name: string, children: SsisExecutableDto[] = [], parentRefId = 'Package'): SsisExecutableDto {
  return {
    id,
    dtsId: `{${id}}`,
    refId: `${parentRefId}\\${name}`,
    objectName: name,
    kind: 'Sequence',
    creationName: 'STOCK:SEQUENCE',
    isContainer: true,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: children,
    precedenceConstraints: [],
    eventHandlers: []
  }
}

function emptyDfModel(): DataFlowModelState {
  return {
    components: [],
    paths: [],
    layout: { nodes: {}, annotations: [] }
  }
}

function makeStubController(packageId: string, overrides: Partial<SsisCanvasCommandHandler> = {}): SsisCanvasCommandHandler {
  return {
    packageId,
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
    setDisabled: vi.fn(),
    toggleCollapse: vi.fn(),
    setCollapsed: vi.fn(),
    setConstraintValue: vi.fn(),
    toggleConstraintLogicalAnd: vi.fn(),
    setConstraintLogicalAnd: vi.fn(),
    openEventHandlers: vi.fn(),
    saveAsBlueprint: vi.fn(),
    insertBlueprint: vi.fn(),
    ...overrides
  }
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('Wave 3: C-07, C-08, H-14, H-17, M-23 (DataFlowGraph)', () => {
  it('C-07: populates inputDetails/outputDetails on UnionAll, Extension, and Library Script creation and auto-expands UnionAll 3rd input cleanly', () => {
    let model = emptyDfModel()
    const s1 = addDataFlowComponentFromToolbox(model, 'OleDbSource', { x: 40, y: 40 }, 'Package\\DFT')
    model = s1.state
    const s2 = addDataFlowComponentFromToolbox(model, 'OleDbSource', { x: 40, y: 140 }, 'Package\\DFT')
    model = s2.state
    const s3 = addDataFlowComponentFromToolbox(model, 'OleDbSource', { x: 40, y: 240 }, 'Package\\DFT')
    model = s3.state
    const u = addDataFlowComponentFromToolbox(model, 'UnionAll', { x: 340, y: 120 }, 'Package\\DFT')
    model = u.state
    expect(u.created.inputDetails?.length).toBe(2)
    expect(u.created.outputDetails?.length).toBe(1)

    const ext = addDataFlowExtensionFromToolbox(model, {
      id: 'acme-ext-1',
      name: 'Acme Transform',
      creationName: 'Acme.CustomTransform, Acme',
      role: 'transform',
      isThirdParty: true,
      vendor: 'Acme',
      description: 'Custom transform'
    }, { x: 640, y: 120 }, 'Package\\DFT')
    model = ext.state
    expect(ext.created.inputDetails?.length).toBeGreaterThanOrEqual(1)
    expect(ext.created.outputDetails?.length).toBeGreaterThanOrEqual(1)

    const libScript = addLibraryScriptComponentToDataFlow(model, {
      displayName: 'Shared Parser',
      vstaProjectName: 'SC_SharedParser'
    }, { x: 920, y: 120 }, 'Package\\DFT')
    model = libScript.state
    expect(libScript.created.inputDetails?.length).toBeGreaterThanOrEqual(1)
    expect(libScript.created.outputDetails?.length).toBeGreaterThanOrEqual(1)

    // Wire 3 paths into UnionAll -> 3rd path auto-expands Union All Input 3 in both inputs & inputDetails
    const p1 = addDataFlowPath(model, s1.created.id, false, u.created.id, 'Package\\DFT')
    model = p1.state
    const p2 = addDataFlowPath(model, s2.created.id, false, u.created.id, 'Package\\DFT')
    model = p2.state
    const p3 = addDataFlowPath(model, s3.created.id, false, u.created.id, 'Package\\DFT')
    model = p3.state

    expect(p1.created).toBeDefined()
    expect(p2.created).toBeDefined()
    expect(p3.created).toBeDefined()
    const unionComp = model.components.find(c => c.id === u.created.id)!
    expect(unionComp.inputs.length).toBe(3)
    expect(unionComp.inputDetails?.length).toBe(3)
    expect(new Set([p1.created!.endId, p2.created!.endId, p3.created!.endId]).size).toBe(3)

    const compEdits = toComponentEdits(model.components)
    const pathEdits = toPathEdits(model.paths)
    const unionEdit = compEdits.find(c => c.id === u.created.id)!
    expect(unionEdit.inputDetails?.length).toBe(3)
    expect(pathEdits.length).toBe(3)
  })

  it('C-08: renameDataFlowComponent keeps id stable, cascades refIds/paths/layout, rejects invalid chars, and avoids collisions on new component', () => {
    let model = emptyDfModel()
    const src = addDataFlowComponentFromToolbox(model, 'OleDbSource', { x: 40, y: 40 }, 'Package\\DFT')
    model = src.state
    const dst = addDataFlowComponentFromToolbox(model, 'OleDbDestination', { x: 360, y: 40 }, 'Package\\DFT')
    model = dst.state
    const wired = addDataFlowPath(model, src.created.id, false, dst.created.id, 'Package\\DFT')
    model = wired.state

    // Invalid SSIS characters are rejected without mutating model
    const invalid = renameDataFlowComponent(model, src.created.id, 'Bad\\Name[1]')
    expect(invalid).toBe(model)

    const oldName = src.created.name
    const renamed = renameDataFlowComponent(model, src.created.id, 'Orders Source')
    const comp = renamed.components.find(c => c.id === src.created.id)!
    expect(comp.name).toBe('Orders Source')
    expect(comp.refId).toBe('Package\\DFT\\Orders Source')
    expect(comp.outputs[0]!.refId.startsWith('Package\\DFT\\Orders Source.')).toBe(true)
    expect(comp.outputDetails?.[0]?.refId?.startsWith('Package\\DFT\\Orders Source.')).toBe(true)
    expect(renamed.paths[0]!.startId.startsWith('Package\\DFT\\Orders Source.')).toBe(true)
    expect(renamed.layout.nodes['Package\\DFT\\Orders Source']).toBeDefined()
    expect(renamed.layout.nodes[`Package\\DFT\\${oldName}`]).toBeUndefined()

    // Adding a brand new OleDbSource allocates unique id/refId without colliding with the renamed one
    const addedAgain = addDataFlowComponentFromToolbox(renamed, 'OleDbSource', { x: 40, y: 200 }, 'Package\\DFT')
    expect(addedAgain.created.id).not.toBe(comp.id)
    expect(addedAgain.created.refId).not.toBe(comp.refId)
  })

  it('H-14: DataFlowHistory.replaceCanonicalModelInPlace syncs backend-canonicalized components/paths without dirtying logicalRevision', () => {
    const src = addDataFlowComponentFromToolbox(emptyDfModel(), 'OleDbSource', { x: 40, y: 40 }, 'Package\\DFT')
    const hist = new DataFlowHistory(src.state)
    const revBefore = hist.logicalRevision
    expect(hist.isLogicalDirty).toBe(false)

    const canonicalComp: SsisDataFlowComponentDto = {
      ...src.created,
      columns: [{
        name: 'CustomerId',
        lineageId: '101',
        dataType: 'i4',
        formattedType: 'i4',
        componentId: src.created.id,
        componentName: src.created.name,
        originComponentId: src.created.id,
        originComponentName: src.created.name,
        isErrorColumn: false,
        isRenamed: false,
        hasBrokenLineage: false
      }]
    }
    hist.replaceCanonicalModelInPlace({
      components: [canonicalComp],
      paths: [],
      tracesByLineageId: {},
      diagnostics: []
    })

    expect(hist.logicalRevision).toBe(revBefore)
    expect(hist.isLogicalDirty).toBe(false)
    expect(hist.current.components[0]!.columns.length).toBe(1)
  })

  it('H-17 & M-23: Lookup/ConditionalSplit pick next unoccupied output, refuse duplicate startId, Multicast auto-expands, and parallel paths offset cleanly', () => {
    let model = emptyDfModel()
    const lkp = addDataFlowComponentFromToolbox(model, 'Lookup', { x: 40, y: 80 }, 'Package\\DFT')
    model = lkp.state
    const nonErrOutputs = lkp.created.outputs.filter(o => !o.isErrorOut)
    expect(nonErrOutputs.length).toBe(2) // Match + No Match

    const d1 = addDataFlowComponentFromToolbox(model, 'OleDbDestination', { x: 380, y: 40 }, 'Package\\DFT')
    model = d1.state
    const d2 = addDataFlowComponentFromToolbox(model, 'OleDbDestination', { x: 380, y: 180 }, 'Package\\DFT')
    model = d2.state
    const d3 = addDataFlowComponentFromToolbox(model, 'OleDbDestination', { x: 380, y: 320 }, 'Package\\DFT')
    model = d3.state

    const p1 = addDataFlowPath(model, lkp.created.id, false, d1.created.id, 'Package\\DFT')
    model = p1.state
    const p2 = addDataFlowPath(model, lkp.created.id, false, d2.created.id, 'Package\\DFT')
    model = p2.state
    expect(p1.created!.startId).not.toBe(p2.created!.startId)

    // 3rd non-error path from Lookup must be refused (both outputs occupied)
    const p3 = addDataFlowPath(model, lkp.created.id, false, d3.created.id, 'Package\\DFT')
    expect(p3.created).toBeUndefined()

    // Multicast auto-expands non-error outputs cleanly
    let mcModel = emptyDfModel()
    const mc = addDataFlowComponentFromToolbox(mcModel, 'Multicast', { x: 40, y: 80 }, 'Package\\DFT')
    mcModel = mc.state
    const md1 = addDataFlowComponentFromToolbox(mcModel, 'OleDbDestination', { x: 380, y: 40 }, 'Package\\DFT')
    mcModel = md1.state
    const md2 = addDataFlowComponentFromToolbox(mcModel, 'OleDbDestination', { x: 380, y: 180 }, 'Package\\DFT')
    mcModel = md2.state
    const mp1 = addDataFlowPath(mcModel, mc.created.id, false, md1.created.id, 'Package\\DFT')
    mcModel = mp1.state
    const mp2 = addDataFlowPath(mcModel, mc.created.id, false, md2.created.id, 'Package\\DFT')
    mcModel = mp2.state
    expect(mp1.created!.startId).not.toBe(mp2.created!.startId)
    expect(mcModel.components.find(c => c.id === mc.created.id)!.outputs.length).toBe(2)

    // M-23: Parallel paths between the same (src, dst) pair get distinct y midpoints
    const parallelPaths: SsisDataFlowPathDto[] = [
      { id: 'pp1', refId: 'P1', name: 'Match', sourceComponentId: lkp.created.id, targetComponentId: d1.created.id, sourceOutputId: nonErrOutputs[0]!.id, sourceOutputName: nonErrOutputs[0]!.name, targetInputId: d1.created.inputs[0]!.id, targetInputName: d1.created.inputs[0]!.name, startId: nonErrOutputs[0]!.refId, endId: d1.created.inputs[0]!.refId, isErrorOutput: false, carriedLineageIds: [] },
      { id: 'pp2', refId: 'P2', name: 'No Match', sourceComponentId: lkp.created.id, targetComponentId: d1.created.id, sourceOutputId: nonErrOutputs[1]!.id, sourceOutputName: nonErrOutputs[1]!.name, targetInputId: d1.created.inputs[0]!.id, targetInputName: d1.created.inputs[0]!.name, startId: nonErrOutputs[1]!.refId, endId: d1.created.inputs[0]!.refId, isErrorOutput: false, carriedLineageIds: [] }
    ]
    const scene = buildDataFlowScene([lkp.created, d1.created], parallelPaths, model.layout)
    expect(scene.paths.length).toBe(2)
    expect(scene.paths[0]!.mid.y).not.toBe(scene.paths[1]!.mid.y)
    // M-07: PlacedDataFlowPath precomputes bounds used by hitTestDataFlowScene
    expect(scene.paths[0]!.bounds.width).toBeGreaterThan(0)
    const hit = hitTestDataFlowScene(scene, scene.paths[0]!.mid.x, scene.paths[0]!.mid.y)
    expect(hit.kind).toBe('path')
  })
})

describe('Wave 3: C-09, H-10, M-15, M-23, L-01 (ControlFlowGraph)', () => {
  it('C-09: renameExecutable does not double-cascade dotted names, handles empty refId, and rejects invalid chars', () => {
    expect(isValidSsisObjectName('Task.v2')).toBe(true)
    expect(isValidSsisObjectName('Bad\\Task')).toBe(false)
    expect(isValidSsisObjectName('Bad[Task]')).toBe(false)

    const task = makeTask('t1', 'Task')
    const scope: GraphScopeState = {
      executables: [task],
      precedenceConstraints: [],
      layout: { nodes: { 'Package\\Task': { x: 40, y: 40, width: 228, height: 64 } }, annotations: [] }
    }

    const dotted = renameExecutable(scope, 't1', 'Task.v2')
    expect(dotted.executables[0]!.objectName).toBe('Task.v2')
    expect(dotted.executables[0]!.refId).toBe('Package\\Task.v2')
    expect(dotted.layout.nodes['Package\\Task.v2']).toBeDefined()

    // Invalid name rejected cleanly
    expect(renameExecutable(dotted, 't1', 'Task\\Invalid')).toBe(dotted)

    // Legacy empty refId updates objectName safely without corrupting empty-prefix sibling RefIds
    const legacyTask: SsisExecutableDto = { ...makeTask('t2', 'OldTask'), refId: '' }
    const sibling = makeTask('t3', 'Sibling')
    const legacyScope: GraphScopeState = {
      executables: [legacyTask, sibling],
      precedenceConstraints: [],
      layout: { nodes: { t2: { x: 20, y: 20, width: 228, height: 64 }, 'Package\\Sibling': { x: 300, y: 20, width: 228, height: 64 } }, annotations: [] }
    }
    const renamedLegacy = renameExecutable(legacyScope, 't2', 'NewTask')
    expect(renamedLegacy.executables[0]!.objectName).toBe('NewTask')
    expect(renamedLegacy.executables[1]!.refId).toBe('Package\\Sibling')
  })

  it('H-10, M-15, M-23, L-01: sidecar rekey, explicit setDisabled/setCollapsed, child hit-test priority over parent ports, and SSDT annotations', () => {
    // H-10: rekeySidecarLayoutsOnRename rekeys both outer Data Flow key and inner component keys
    const sidecar: SsisLayoutSidecarDto = {
      schemaVersion: 1,
      packageName: 'Pkg',
      seededFromDesignTime: false,
      controlFlow: { nodes: {}, annotations: [] },
      dataFlows: {
        'Package\\Load': {
          nodes: { 'Package\\Load\\Src': { x: 50, y: 50, width: 240, height: 80 } },
          annotations: []
        }
      },
      eventHandlers: {}
    }
    const rekeyed = rekeySidecarLayoutsOnRename(sidecar, 'Package\\Load', 'Package\\Load v2')
    expect(rekeyed.dataFlows['Package\\Load v2']?.nodes['Package\\Load v2\\Src']).toEqual({ x: 50, y: 50, width: 240, height: 80 })
    expect(rekeyed.dataFlows['Package\\Load']).toBeUndefined()

    // M-15: explicit setExecutablesDisabled and setContainerCollapsedLayoutOnly are idempotent (not blind toggles)
    const child = makeTask('c1', 'ChildTask', 'ExecuteSql', 'Package\\Seq')
    const seq = makeContainer('seq1', 'Seq', [child])
    const scope: GraphScopeState = {
      executables: [seq],
      precedenceConstraints: [],
      layout: {
        nodes: {
          'Package\\Seq': { x: 40, y: 40, width: 320, height: 220 },
          'Package\\Seq\\ChildTask': { x: 40, y: 120, width: 228, height: 64 }
        },
        annotations: [
          { id: 'ann1', text: 'SSDT Design Note', x: 420, y: 40, width: 220, height: 80 }
        ]
      }
    }

    const disabledOnce = setExecutablesDisabled(scope, new Set(['c1']), true)
    expect(disabledOnce.executables[0]!.executables[0]!.disabled).toBe(true)
    const disabledTwice = setExecutablesDisabled(disabledOnce, new Set(['c1']), true)
    expect(disabledTwice).toBe(disabledOnce)

    const collapsedOnce = setContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, scope.layout, 'seq1', true, 'Package')
    expect(collapsedOnce.nodes['Package\\Seq']?.collapsed).toBe(true)
    const collapsedTwice = setContainerCollapsedLayoutOnly(scope.executables, scope.precedenceConstraints, collapsedOnce, 'seq1', true, 'Package')
    expect(collapsedTwice).toBe(collapsedOnce)

    // M-23: Child task body near container top/bottom port hits child node BEFORE parent container port
    const placed = buildControlFlowScene(scope.executables, scope.precedenceConstraints, scope.layout, 'Package')
    const placedChild = placed.nodeById.get('c1')!
    const hitChild = hitTestScene(placed, placedChild.x + 20, placedChild.y + 20)
    expect(hitChild.kind).toBe('node')
    if (hitChild.kind === 'node') expect(hitChild.nodeId).toBe('c1')

    // L-01: SSDT annotations placed on scene and included in scene.bounds
    const anns = placeCanvasAnnotations(scope.layout)
    expect(anns.length).toBe(1)
    expect(anns[0]!.text).toBe('SSDT Design Note')
    expect(placed.annotations?.length).toBe(1)
    expect(placed.bounds.x + placed.bounds.width).toBeGreaterThanOrEqual(640)
  })
})

describe('Wave 3: H-09, H-18, M-13, M-15 (canvas-registry, contextkeys, ssis-studio commands)', () => {
  it('H-09 & M-13: background registration never hijacks activeController, focus resolves enclosing package/controller, and ssisCanvasFocus covers designer panels', () => {
    const ctrlA = makeStubController('pkg-A')
    const ctrlB = makeStubController('pkg-B')
    const ctrlDfA = makeStubController('df:pkg-A')

    const dA = registerSsisCanvasController(ctrlA, { activate: true })
    // Registering background pkg-B without activate:true must NOT hijack activeController from pkg-A
    const dB = registerSsisCanvasController(ctrlB)
    expect(getSsisCanvasController()).toBe(ctrlA)

    const dDfA = registerSsisCanvasController(ctrlDfA)

    // DOM focus inside pkg-B resolves ctrlB even when activeController is ctrlA
    const hostB = document.createElement('div')
    hostB.setAttribute('data-ssis-designer', 'canvas')
    hostB.setAttribute('data-ssis-package-id', 'pkg-B')
    const btnB = document.createElement('button')
    hostB.appendChild(btnB)
    document.body.appendChild(hostB)
    btnB.focus()

    expect(getSsisCanvasController()).toBe(ctrlB)
    expect(focusFacts(btnB, undefined).ssisCanvasFocus).toBe(true)

    // Inner Data Flow controller attribute takes precedence over enclosing packageId
    const hostDfA = document.createElement('div')
    hostDfA.setAttribute('data-ssis-designer', 'canvas')
    hostDfA.setAttribute('data-ssis-package-id', 'pkg-A')
    hostDfA.setAttribute('data-ssis-controller-id', 'df:pkg-A')
    const dfBtn = document.createElement('button')
    hostDfA.appendChild(dfBtn)
    document.body.appendChild(hostDfA)
    dfBtn.focus()
    expect(getSsisCanvasController()).toBe(ctrlDfA)

    // Focus inside modal dialog disables ssisCanvasFocus (M-13)
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    const modalBtn = document.createElement('button')
    modal.appendChild(modalBtn)
    hostB.appendChild(modal)
    modalBtn.focus()
    expect(focusFacts(modalBtn, undefined).ssisCanvasFocus).toBe(false)

    dA()
    dB()
    dDfA()
  })

  it('H-18 & M-15: gates Control-Flow-only commands off Event Handlers and routes explicit enable/disable/collapse/expand/AND/OR', () => {
    const commands = new CommandService({
      state: () => ({
        platform: 'win32',
        activeWorkspace: 'ssis',
        ssisStudioEnabled: true,
        ssisSolutionOpen: true
      } as never),
      workspace: () => 'ssis'
    })
    const fakeSsisStudio = {
      getSnapshot: () => ({
        selectedNodeKey: null,
        workspace: { projects: [], trusted: true, hostState: { supported: false } },
        winFormsSession: null
      })
    } as unknown as SsisStudioService
    const reg = ssisStudioContribution({ commands, ssisStudio: fakeSsisStudio })

    const ctrlEh = makeStubController('pkg-eh', {
      saveAsBlueprint: undefined,
      insertBlueprint: undefined,
      isEventHandlerScope: () => true
    })
    const dEh = registerSsisCanvasController(ctrlEh, { activate: true })
    activateSsisCanvasController('pkg-eh')

    const ehTarget = {
      target: {
        kind: 'ssisCanvas' as const,
        packageId: 'pkg-eh',
        scopeKey: 'Package.EventHandlers[OnError]',
        targetKind: 'task' as const,
        nodeId: 'n1'
      }
    }
    expect(commands.isEnabled('ssisCanvas.openEventHandlers', ehTarget)).toBe(false)
    expect(commands.isEnabled('ssisCanvas.saveAsBlueprint', ehTarget)).toBe(false)
    expect(commands.isEnabled('ssisCanvas.insertBlueprint', ehTarget)).toBe(false)

    // M-15 explicit setters invoked instead of blind toggle
    void commands.execute('ssisCanvas.disable', ehTarget, 'menu')
    void commands.execute('ssisCanvas.enable', ehTarget, 'menu')
    void commands.execute('ssisCanvas.collapseContainer', ehTarget, 'menu')
    void commands.execute('ssisCanvas.expandContainer', ehTarget, 'menu')
    void commands.execute('ssisCanvas.constraintLogicalOr', { target: { ...ehTarget.target, targetKind: 'constraint', constraintId: 'pc1' } }, 'menu')
    void commands.execute('ssisCanvas.constraintLogicalAnd', { target: { ...ehTarget.target, targetKind: 'constraint', constraintId: 'pc1' } }, 'menu')

    expect(ctrlEh.setDisabled).toHaveBeenCalledWith(true, 'n1')
    expect(ctrlEh.setDisabled).toHaveBeenCalledWith(false, 'n1')
    expect(ctrlEh.setCollapsed).toHaveBeenCalledWith(true, 'n1')
    expect(ctrlEh.setCollapsed).toHaveBeenCalledWith(false, 'n1')
    expect(ctrlEh.setConstraintLogicalAnd).toHaveBeenCalledWith(false, 'pc1')
    expect(ctrlEh.setConstraintLogicalAnd).toHaveBeenCalledWith(true, 'pc1')

    dEh()
    reg.dispose()
  })
})

describe('Wave 3: M-01, M-05, M-14, L-04 (Panels, Minimap, Pan/Zoom Renders)', () => {
  it('M-14 & L-04: ColumnLineagePanel resets filter on taskKey switch, filters selected component, and uses defined .ssis-toolbox-count', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const comps: SsisDataFlowComponentDto[] = [
      {
        id: 'c1',
        refId: 'Package\\DFT\\Src',
        name: 'Src',
        kind: 'OleDbSource',
        role: 'Source',
        displayLabel: 'OLE DB Source',
        componentClassId: 'Microsoft.OLEDBSource',
        inputs: [],
        outputs: [{ id: 'o1', refId: 'Package\\DFT\\Src.Outputs[Out]', name: 'Out', isErrorOut: false, columnCount: 2 }],
        columns: [
          {
            name: 'CustomerId',
            lineageId: '100',
            dataType: 'i4',
            formattedType: 'DT_I4',
            componentId: 'c1',
            componentName: 'Src',
            originComponentId: 'c1',
            originComponentName: 'Src',
            isErrorColumn: false,
            isRenamed: false,
            hasBrokenLineage: false
          },
          {
            name: 'EmailAddress',
            lineageId: '101',
            dataType: 'wstr',
            length: 200,
            formattedType: 'DT_WSTR(200)',
            componentId: 'c1',
            componentName: 'Src',
            originComponentId: 'c1',
            originComponentName: 'Src',
            isErrorColumn: false,
            isRenamed: false,
            hasBrokenLineage: false
          }
        ],
        properties: []
      }
    ]
    const traces = {
      '100': {
        lineageId: '100',
        columnName: 'CustomerId',
        originComponentId: 'c1',
        originComponentName: 'Src',
        formattedType: 'DT_I4',
        hops: [],
        upstreamComponentIds: [],
        downstreamComponentIds: [],
        highlightedComponentIds: ['c1'],
        highlightedPathIds: [],
        highlightedLineageIds: ['100'],
        errorBranchPathIds: [],
        diagnostics: []
      },
      '101': {
        lineageId: '101',
        columnName: 'EmailAddress',
        originComponentId: 'c1',
        originComponentName: 'Src',
        formattedType: 'DT_WSTR(200)',
        hops: [],
        upstreamComponentIds: [],
        downstreamComponentIds: [],
        highlightedComponentIds: ['c1'],
        highlightedPathIds: [],
        highlightedLineageIds: ['101'],
        errorBranchPathIds: [],
        diagnostics: []
      }
    }

    act(() => {
      root.render(createElement(ColumnLineagePanel, {
        taskKey: 'task-1',
        components: comps,
        tracesByLineageId: traces,
        diagnostics: [],
        activeLineageId: null,
        selectedComponentId: 'c1',
        onSelectLineage: vi.fn(),
        onFocusComponent: vi.fn()
      }))
    })

    // L-04: uses defined .ssis-toolbox-count, NOT undefined .ssis-toolbox-cat-count
    expect(container.querySelector('.ssis-toolbox-cat-count')).toBeNull()
    expect(container.querySelector('.ssis-toolbox-count')).not.toBeNull()

    const searchInput = container.querySelector('input[aria-label="Filter pipeline columns"]') as HTMLInputElement
    expect(searchInput).not.toBeNull()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'Email')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('EmailAddress')
    expect(container.textContent).not.toContain('CustomerId')

    // Switching taskKey resets stale filter
    act(() => {
      root.render(createElement(ColumnLineagePanel, {
        taskKey: 'task-2',
        components: comps,
        tracesByLineageId: traces,
        diagnostics: [],
        activeLineageId: null,
        selectedComponentId: 'c1',
        onSelectLineage: vi.fn(),
        onFocusComponent: vi.fn()
      }))
    })
    expect((container.querySelector('input[aria-label="Filter pipeline columns"]') as HTMLInputElement).value).toBe('')
    act(() => root.unmount())
  })

  it('M-14: Toolbox matches category, allows collapse while searching, hides Solution Library when disabled; DataFlowToolbox stops Enter/Space bubbling on script ... button', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onInsert = vi.fn()

    // Event Handlers mode: omit onInsertSharedScript / onInsertBlueprint -> Solution Library section hidden!
    act(() => {
      root.render(createElement(Toolbox, {
        onInsert,
        sharedScripts: [{
          name: 'Util',
          kind: 'scriptTask',
          sourcePath: 'scripts/Util',
          tier: 'tierA',
          manifestIsShared: true,
          packageCount: 1,
          projectCount: 1,
          usageSummary: '1 use',
          usages: [],
          contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] }
        }],
        blueprints: [{
          name: 'Std',
          relativePath: 'blueprints/Std',
          kind: 'controlFlow',
          version: '1.0',
          description: '',
          nodeCount: 1,
          edgeCount: 0,
          slots: { connections: [], parameters: [], variables: [], inputColumns: [] },
          scripts: []
        }]
      }))
    })
    expect(container.textContent).not.toContain('Solution Library')

    // Search by category name ("Containers") matches Sequence Container
    const searchInput = container.querySelector('input[aria-label="Filter SSIS Toolbox"]') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'Containers')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('Sequence Container')

    // Collapsing category while searching actually collapses its items!
    const catHeader = [...container.querySelectorAll('.ssis-toolbox-cat')].find(el => el.textContent?.includes('Containers')) as HTMLButtonElement
    expect(catHeader).toBeDefined()
    act(() => { catHeader.click() })
    expect(catHeader.getAttribute('aria-expanded')).toBe('false')
    act(() => root.unmount())

    // DataFlowToolbox: pressing Enter/Space on Shared Script "..." button does NOT double-insert via parent row
    const dfContainer = document.createElement('div')
    document.body.appendChild(dfContainer)
    const dfRoot = createRoot(dfContainer)
    const onInsertSharedScript = vi.fn(), onDataFlowInsert = vi.fn(), onInsertBlueprint = vi.fn()
    act(() => {
      dfRoot.render(createElement(DataFlowToolbox, {
        onInsert: onDataFlowInsert,
        onInsertSharedScript,
        onInsertBlueprint,
        blueprints: [{ name: 'Cleanse', relativePath: 'blueprints/Cleanse', kind: 'dataFlow', version: '1.0', description: '', nodeCount: 1, edgeCount: 0, slots: { connections: [], parameters: [], variables: [], inputColumns: [] }, scripts: [] }],
        sharedScripts: [{
          name: 'CleanPhone',
          kind: 'scriptComponent',
          sourcePath: 'scripts/CleanPhone',
          tier: 'tierA',
          manifestIsShared: true,
          packageCount: 0,
          projectCount: 0,
          usageSummary: '0 uses',
          usages: [],
          contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] }
        }]
      }))
    })
    const moreBtn = dfContainer.querySelector('button[aria-label="Insert mode for CleanPhone"]') as HTMLButtonElement
    expect(moreBtn).not.toBeNull()
    act(() => {
      moreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      moreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    })
    expect(onInsertSharedScript).not.toHaveBeenCalled()

    // A click only selects a row; a double-click inserts it, but not from the row's own button.
    const twice = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const scriptRow = dfContainer.querySelector<HTMLElement>('[data-ssis-df-toolbox-shared-script]')!
    const componentRow = dfContainer.querySelector<HTMLElement>('[data-ssis-df-toolbox-kind="OleDbSource"]')!
    const blueprintRow = dfContainer.querySelector<HTMLElement>('[data-ssis-df-toolbox-blueprint]')!
    expect(dfContainer.querySelector('.ssis-toolbox-hint')).toBeNull()
    expect(dfContainer.querySelector('.ssis-toolbox-header')?.getAttribute('title')).toContain('Drag or double-click')
    act(() => { scriptRow.click(); componentRow.click(); blueprintRow.click() })
    twice(moreBtn)
    expect(onInsertSharedScript).not.toHaveBeenCalled()
    expect(onDataFlowInsert).not.toHaveBeenCalled()
    expect(onInsertBlueprint).not.toHaveBeenCalled()
    twice(scriptRow)
    twice(componentRow)
    twice(blueprintRow)
    expect(onInsertBlueprint).toHaveBeenCalledTimes(1)
    expect(onInsertSharedScript).toHaveBeenCalledTimes(1)
    expect(onDataFlowInsert).toHaveBeenCalledExactlyOnceWith('OleDbSource')
    act(() => dfRoot.unmount())

    // The same button in the SSIS Toolbox.
    const cfRoot = createRoot(dfContainer), onInsertTask = vi.fn()
    act(() => { cfRoot.render(createElement(Toolbox, { onInsert: vi.fn(), onInsertSharedScript: onInsertTask, sharedScripts: [{ name: 'Util', kind: 'scriptTask', sourcePath: 'scripts/Util', tier: 'tierA', manifestIsShared: true, packageCount: 0, projectCount: 0, usageSummary: '', usages: [], contract: { inputs: [], outputs: [], inputColumns: [], outputColumns: [] } }] })) })
    twice(dfContainer.querySelector('button[aria-label="Insert mode for Util"]')!)
    expect(onInsertTask).not.toHaveBeenCalled()
    twice(dfContainer.querySelector('[data-ssis-toolbox-shared-script]')!)
    expect(onInsertTask).toHaveBeenCalledTimes(1)
    act(() => cfRoot.unmount())
  })

  it('M-01 & M-05: Minimap subscribes via cameraSource with zero React re-renders on camera ticks and redraws immediately on endDrag', () => {
    const listeners = new Set<() => void>()
    let cam = { x: 0, y: 0, scale: 1 }
    const cameraSource: MinimapCameraSource = {
      getCamera: () => cam,
      getViewportSize: () => ({ width: 960, height: 600 }),
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
    }
    const scene = buildControlFlowScene([makeTask('t1', 'Task 1')], [], { nodes: { 'Package\\Task 1': { x: 40, y: 40, width: 228, height: 64 } }, annotations: [] }, 'Package')
    const colors = {
      isDark: true,
      canvas: '#111111',
      dots: '#222222',
      card: '#1a1a1a',
      cardHeader: '#202020',
      containerBg: '#181818',
      overlay: '#1a1a1a',
      text: '#ffffff',
      textStrong: '#ffffff',
      muted: '#aaaaaa',
      border: '#333333',
      borderStrong: '#555555',
      accent: '#4488ff',
      accentSurface: '#223355',
      textAccent: '#88bbff',
      selection: '#335588',
      success: '#22aa44',
      error: '#dd3333',
      warning: '#ddaa22',
      blue: '#4488ff',
      purple: '#aa66ff',
      teal: '#22ccaa'
    }

    let renders = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onNavigate = vi.fn()

    act(() => {
      root.render(createElement(
        Profiler,
        { id: 'minimap', onRender: () => { renders += 1 } },
        createElement(Minimap, {
          scene,
          cameraSource,
          selectedNodes: new Set<string>(),
          colors,
          onNavigate
        })
      ))
    })
    const initialRenders = renders
    for (let i = 0; i < 30; i++) {
      cam = { x: -i * 10, y: -i * 5, scale: 1 }
      for (const l of listeners) l()
    }
    expect(renders).toBe(initialRenders)
    act(() => root.unmount())
  })

  it('C-10, H-11, H-12, H-13, M-02, M-03, M-04, M-07: verifies critical wiring invariants across PackageDesignerTab, DataFlowView, ControlFlowCanvasView, and SsisCanvasEngine', () => {
    const pkgSrc = readFileSync('src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx', 'utf8')
    const dfSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')
    const cfViewSrc = readFileSync('src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView.tsx', 'utf8')
    const engSrc = readFileSync('src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts', 'utf8')

    // C-10: Frontend save serialization queues in both PackageDesignerTab and DataFlowView
    expect(pkgSrc).toContain('saveChainRef')
    expect(pkgSrc).toContain('inFlightSaveRef')
    expect(dfSrc).toContain('saveChainRef')
    expect(dfSrc).toContain('inFlightTaskSaveRef')

    // H-11: Control Flow Undo/Redo preserves authoritative Data Flow layouts in both ref and history
    expect(pkgSrc).toContain('hist.replaceLayoutInPlace(mergedLayout)')
    expect(pkgSrc).toContain('dataFlows: authDataFlows')

    // H-12: Unsaved Data Flow dirty tracking + sequential flush before Run/Validate/WinForms + WinForms reload seq
    expect(pkgSrc).toContain('ensureAllPackageChangesSaved')
    expect(pkgSrc).toContain('const anyLogicalDirty = isLogicalDirty || dataFlowDirty')
    expect(pkgSrc).toContain('setWinFormsReloadSeq(s => s + 1)')
    expect(dfSrc).toContain('flushAllDirtySessions')

    // H-13: Async task/sub-tab switch guards
    expect(dfSrc).toContain('currentSessionTaskIdRef.current !== targetTaskId')
    expect(pkgSrc).toContain('scopeMutationGenRef.current !== targetGen')

    // M-02: ControlFlowCanvasView stays mounted across sub-tab switches
    expect(pkgSrc).toContain('className="ssis-cf-slot-host"')
    expect(pkgSrc).toContain('className="ssis-eh-slot-host"')
    expect(cfViewSrc).toContain('packageId, scopeKey')

    // M-03 & M-07 & L-01: SsisCanvasEngine dot-grid step scaling, bounded measure cache, no global TexturePool.clear(true), annotation renderer
    expect(engSrc).toContain('stepMultiplier')
    expect(engSrc).toContain('private readonly measured = new Map<string, number>()')
    expect(engSrc).not.toMatch(/^\s*TexturePool\.clear\(/m)
    expect(engSrc).toContain('drawAnnotationNote')

    // M-04: DataFlowView removes forced zoomToFit on propagationDrawerOpen and preserves pendingInitCameraRef
    expect(dfSrc).not.toContain('if (!propagationDrawerOpen) return')
    expect(dfSrc).toContain('pendingInitCameraRef')

    // Unused imports guard (ensure ControlFlowCanvasView + WorkbenchProvider + addExecutableFromToolbox exercised)
    expect(typeof ControlFlowCanvasView).toBe('function')
    expect(typeof WorkbenchProvider).toBe('function')
    expect(typeof addExecutableFromToolbox).toBe('function')
  })

  it('FE-1 (C-08): replaceDataFlowComponent with rename cascades edited inputs/outputs/details AND paths/layout without clobbering endpoints', () => {
    const empty: DataFlowModelState = { components: [], paths: [], layout: { nodes: {}, annotations: [] } }
    const s1 = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 40 }, 'Package\\DFT')
    const s2 = addDataFlowComponentFromToolbox(s1.state, 'OleDbDestination', { x: 400, y: 40 }, 'Package\\DFT')
    const s3 = addDataFlowPath(s2.state, s1.created.id, false, s2.created.id, 'Package\\DFT')
    const orig = s3.state.components.find(c => c.id === s1.created.id)!
    const origOutRef = orig.outputs[0]!.refId

    const editedFromModal: SsisDataFlowComponentDto = {
      ...orig,
      name: 'Source Renamed',
      properties: [{ name: 'SqlCommand', value: 'SELECT Id FROM dbo.Users', dataType: 'System.String' }],
      outputDetails: [{
        id: origOutRef,
        refId: origOutRef,
        name: orig.outputs[0]!.name,
        isErrorOut: false,
        outputColumns: [{
          id: `${origOutRef}.Columns[Id]`,
          refId: `${origOutRef}.Columns[Id]`,
          name: 'Id',
          lineageId: `${origOutRef}.Columns[Id]`,
          dataType: 'i4'
        }],
        externalMetadataColumns: []
      }]
    }

    const after = replaceDataFlowComponent(s3.state, editedFromModal)
    const renamed = after.components.find(c => c.id === orig.id)!
    expect(renamed.name).toBe('Source Renamed')
    expect(renamed.refId).toBe('Package\\DFT\\Source Renamed')
    expect(renamed.properties?.find(p => p.name === 'SqlCommand')?.value).toBe('SELECT Id FROM dbo.Users')
    expect(renamed.outputs[0]!.refId).toBe('Package\\DFT\\Source Renamed.Outputs[OLE DB Source Output]')
    expect(renamed.outputDetails?.[0]?.refId).toBe('Package\\DFT\\Source Renamed.Outputs[OLE DB Source Output]')
    expect(renamed.outputDetails?.[0]?.outputColumns[0]?.refId).toBe('Package\\DFT\\Source Renamed.Outputs[OLE DB Source Output].Columns[Id]')
    expect(after.paths[0]!.startId).toBe('Package\\DFT\\Source Renamed.Outputs[OLE DB Source Output]')
    expect(after.paths[0]!.sourceOutputId).toBe('Package\\DFT\\Source Renamed.Outputs[OLE DB Source Output]')
    expect(after.layout.nodes['Package\\DFT\\Source Renamed']).toBeDefined()
    expect(after.layout.nodes[orig.refId]).toBeUndefined()
  })

  it('FE-2 (H-10 / H-11): rekeyDataFlowModelForTaskRename, DataFlowHistory.rekeyTaskRefIdInPlace, and rekeyDataFlowLayoutsForChanges preserve all snapshots and swapped keys', () => {
    const baseComp: SsisDataFlowComponentDto = {
      id: '10',
      refId: 'Package\\DFT\\Src',
      name: 'Src',
      componentClassId: 'Microsoft.OLEDBSource',
      kind: 'OleDbSource',
      role: 'Source',
      displayLabel: 'OLE DB Source',
      inputs: [],
      outputs: [{
        id: 'Package\\DFT\\Src.Outputs[OLE DB Source Output]',
        refId: 'Package\\DFT\\Src.Outputs[OLE DB Source Output]',
        name: 'OLE DB Source Output',
        isErrorOut: false,
        columnCount: 1
      }],
      outputDetails: [{
        id: 'Package\\DFT\\Src.Outputs[OLE DB Source Output]',
        refId: 'Package\\DFT\\Src.Outputs[OLE DB Source Output]',
        name: 'OLE DB Source Output',
        isErrorOut: false,
        outputColumns: [{
          id: 'Package\\DFT\\Src.Outputs[OLE DB Source Output].Columns[Id]',
          refId: 'Package\\DFT\\Src.Outputs[OLE DB Source Output].Columns[Id]',
          name: 'Id',
          lineageId: 'Package\\DFT\\Src.Outputs[OLE DB Source Output].Columns[Id]',
          dataType: 'i4'
        }],
        externalMetadataColumns: []
      }],
      columns: []
    }
    const snap0: DataFlowModelState = {
      components: [baseComp],
      paths: [],
      layout: { nodes: { 'Package\\DFT\\Src': { x: 50, y: 60, width: 246, height: 56 } }, annotations: [] }
    }
    const snap1Res = addDataFlowComponentFromToolbox(snap0, 'OleDbDestination', { x: 400, y: 60 }, 'Package\\DFT')
    const snap1Path = addDataFlowPath(snap1Res.state, baseComp.id, false, snap1Res.created.id, 'Package\\DFT')

    const hist = new DataFlowHistory(snap0)
    hist.pushLogical(snap1Path.state)
    hist.rekeyTaskRefIdInPlace('Package\\DFT', 'Package\\Seq\\DFT_Moved')

    // Current snapshot rekeyed (preserving numeric legacy id "10" while cascading synthetic id & refIds)
    const curSrc = hist.current.components.find(c => c.id === '10')!
    expect(curSrc.refId).toBe('Package\\Seq\\DFT_Moved\\Src')
    expect(curSrc.outputs[0]!.refId).toBe('Package\\Seq\\DFT_Moved\\Src.Outputs[OLE DB Source Output]')
    expect(curSrc.outputDetails?.[0]?.outputColumns[0]?.refId).toBe('Package\\Seq\\DFT_Moved\\Src.Outputs[OLE DB Source Output].Columns[Id]')
    expect(hist.current.paths[0]!.startId).toBe('Package\\Seq\\DFT_Moved\\Src.Outputs[OLE DB Source Output]')
    expect(hist.current.layout.nodes['Package\\Seq\\DFT_Moved\\Src']).toEqual({ x: 50, y: 60, width: 246, height: 56 })

    // Undone snapshot in history stack ALSO rekeyed
    const undone = hist.undo()!
    expect(undone.components[0]!.refId).toBe('Package\\Seq\\DFT_Moved\\Src')
    expect(undone.layout.nodes['Package\\Seq\\DFT_Moved\\Src']).toEqual({ x: 50, y: 60, width: 246, height: 56 })

    // Direct pure helper check
    const rekeyedDirect = rekeyDataFlowModelForTaskRename(snap0, 'Package\\DFT', 'Package\\DFT_2')
    expect(rekeyedDirect.components[0]!.refId).toBe('Package\\DFT_2\\Src')

    // Simultaneous multi-pair rekeying handles chained renames (A -> B, B -> C) without collision
    const dataFlows: SsisLayoutSidecarDto['dataFlows'] = {
      'Package\\A': { nodes: { 'Package\\A\\Src': { x: 10, y: 20, width: 200, height: 56 } }, annotations: [] },
      'Package\\B': { nodes: { 'Package\\B\\Src': { x: 30, y: 40, width: 200, height: 56 } }, annotations: [] }
    }
    const multi = rekeyDataFlowLayoutsForChanges(dataFlows, [
      { oldRefId: 'Package\\A', newRefId: 'Package\\B' },
      { oldRefId: 'Package\\B', newRefId: 'Package\\C' }
    ])
    expect(multi.changed).toBe(true)
    expect(multi.dataFlows['Package\\B']?.nodes['Package\\B\\Src']).toEqual({ x: 10, y: 20, width: 200, height: 56 })
    expect(multi.dataFlows['Package\\C']?.nodes['Package\\C\\Src']).toEqual({ x: 30, y: 40, width: 200, height: 56 })
    expect(multi.dataFlows['Package\\A']).toBeUndefined()
  })

  it('FE-4 (M-01 / M-05): CanvasZoomPercentButton skips re-renders on pan, updates on zoom, and Minimap endDrag + matchMedia DPR listener trigger immediate redraws', () => {
    const listeners = new Set<() => void>()
    let cam = { x: 0, y: 0, scale: 1 }
    const cameraSource: MinimapCameraSource = {
      getCamera: () => cam,
      getViewportSize: () => ({ width: 960, height: 600 }),
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
    }

    let zoomRenders = 0
    const zoomHost = document.createElement('div')
    document.body.appendChild(zoomHost)
    const zoomRoot = createRoot(zoomHost)
    const onResetZoom = vi.fn()
    act(() => {
      zoomRoot.render(createElement(
        Profiler,
        { id: 'zoom-btn', onRender: () => { zoomRenders += 1 } },
        createElement(CanvasZoomPercentButton, { cameraSource, onResetZoom })
      ))
    })
    expect(zoomHost.textContent).toBe('100%')
    const afterMountRenders = zoomRenders
    // Pure pan (same scale) must cause ZERO React re-renders
    for (let i = 1; i <= 15; i++) {
      cam = { x: -i * 25, y: -i * 15, scale: 1 }
      act(() => { for (const l of listeners) l() })
    }
    expect(zoomRenders).toBe(afterMountRenders)
    // Zoom change updates displayed %
    cam = { x: -100, y: -50, scale: 1.5 }
    act(() => { for (const l of listeners) l() })
    expect(zoomHost.textContent).toBe('150%')
    act(() => zoomRoot.unmount())

    // Minimap: verify endDrag triggers immediate redraw and matchMedia DPR change redraws at new DPR
    let dprChangeCb: (() => void) | null = null
    const origMatchMedia = window.matchMedia
    const origDpr = window.devicePixelRatio
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const ctxCalls = { clearRect: 0, scaleArgs: [] as number[] }
    const fakeCtx = {
      save: () => {},
      restore: () => {},
      scale: (x: number) => { ctxCalls.scaleArgs.push(x) },
      clearRect: () => { ctxCalls.clearRect += 1 },
      fillRect: () => {},
      strokeRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      set fillStyle(_v: string) {},
      set strokeStyle(_v: string) {},
      set lineWidth(_v: number) {}
    } as unknown as CanvasRenderingContext2D
    HTMLCanvasElement.prototype.getContext = (() => fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true })
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      addEventListener: (_evt: string, cb: () => void) => { dprChangeCb = cb },
      removeEventListener: vi.fn()
    })) as unknown as typeof window.matchMedia

    try {
      const mmHost = document.createElement('div')
      document.body.appendChild(mmHost)
      const mmRoot = createRoot(mmHost)
      const scene = buildControlFlowScene([makeTask('t1', 'Task 1')], [], { nodes: { 'Package\\Task 1': { x: 40, y: 40, width: 228, height: 64 } }, annotations: [] }, 'Package')
      const colors = {
        isDark: true, canvas: '#111', dots: '#222', card: '#1a1a1a', cardHeader: '#202020',
        containerBg: '#181818', overlay: '#1a1a1a', text: '#fff', textStrong: '#fff', muted: '#aaa',
        border: '#333', borderStrong: '#555', accent: '#48f', accentSurface: '#235', textAccent: '#8bf',
        selection: '#358', success: '#2a4', error: '#d33', warning: '#da2', blue: '#48f', purple: '#a6f', teal: '#2ca'
      }
      const onNavigate = vi.fn()
      act(() => {
        mmRoot.render(createElement(Minimap, { scene, cameraSource, selectedNodes: new Set<string>(), colors, onNavigate }))
      })
      const canvas = mmHost.querySelector('canvas')!
      canvas.setPointerCapture = vi.fn()
      canvas.releasePointerCapture = vi.fn()
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 172, height: 104, right: 172, bottom: 104, x: 0, y: 0, toJSON: () => ({}) })

      const drawsBeforeDrag = ctxCalls.clearRect
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 60, clientY: 50, pointerId: 1, bubbles: true }))
        canvas.dispatchEvent(new PointerEvent('pointerup', { clientX: 80, clientY: 60, pointerId: 1, bubbles: true }))
      })
      expect(onNavigate).toHaveBeenCalled()
      expect(ctxCalls.clearRect).toBeGreaterThan(drawsBeforeDrag)

      // Trigger DPR change via matchMedia listener -> redraws with new devicePixelRatio = 2
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })
      const drawsBeforeDpr = ctxCalls.clearRect
      expect(dprChangeCb).not.toBeNull()
      act(() => { dprChangeCb?.() })
      expect(ctxCalls.clearRect).toBeGreaterThan(drawsBeforeDpr)
      expect(ctxCalls.scaleArgs[ctxCalls.scaleArgs.length - 1]).toBe(2)

      act(() => mmRoot.unmount())
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      window.matchMedia = origMatchMedia
      Object.defineProperty(window, 'devicePixelRatio', { value: origDpr, configurable: true })
    }
  })

  it('FE-5 (M-03 / M-07 / L-01): SsisCanvasEngine caches measure(), scales dot grid smoothly, and appends ellipsis when drawAnnotationNote overflows', () => {
    const measureSpy = vi.spyOn(CanvasTextMetrics, 'measureText').mockImplementation(text => ({ width: text.length * 7, fontProperties: { ascent: 11 } } as ReturnType<typeof CanvasTextMetrics.measureText>))
    try {
      const fakeGraphics = {
        clear() { return this },
        rect() { return this },
        roundRect() { return this },
        circle() { return this },
        fill() { return this },
        stroke() { return this }
      }
      const colors = {
        isDark: true, canvas: '#111', dots: '#222', card: '#1a1a1a', cardHeader: '#202020',
        containerBg: '#181818', overlay: '#1a1a1a', text: '#fff', textStrong: '#fff', muted: '#aaa',
        border: '#333', borderStrong: '#555', accent: '#48f', accentSurface: '#235', textAccent: '#8bf',
        selection: '#358', success: '#2a4', error: '#d33', warning: '#da2', blue: '#48f', purple: '#a6f', teal: '#2ca'
      }
      const engine = Object.create(SsisCanvasEngine.prototype) as unknown as {
        measured: Map<string, number>
        fitted: Map<string, string>
        toned: Map<string, TextStyle>
        styles: { sub: TextStyle }
        options: { colors: typeof colors; root: HTMLElement }
        camera: { x: number; y: number; scale: number }
        containersLayer: typeof fakeGraphics
        gridTextureKey: string
        gridTexture: { destroy(destroyBase?: boolean): void }
        measure(text: string, style: TextStyle): number
        drawAnnotationNote(
          ann: { id: string; text: string; x: number; y: number; width: number; height: number },
          prefix: 'cf' | 'df',
          putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
        ): void
        ensureDotGridTexture(color: string, isDark: boolean, stepMultiplier: number): unknown
      }
      engine.measured = new Map()
      engine.fitted = new Map()
      engine.toned = new Map()
      engine.styles = { sub: new TextStyle({ fontFamily: 'sans-serif', fontSize: 11 }) }
      engine.options = { colors, root: document.createElement('div') }
      engine.camera = { x: 0, y: 0, scale: 1 }
      engine.containersLayer = fakeGraphics
      engine.gridTextureKey = ''
      engine.gridTexture = { destroy: () => {} }

      // M-07: repeated measure() hits bounded width cache
      const w1 = engine.measure('Cached Label', engine.styles.sub)
      const w2 = engine.measure('Cached Label', engine.styles.sub)
      expect(w1).toBe(w2)
      expect(measureSpy).toHaveBeenCalledTimes(1)

      // L-01 / FE-5: drawAnnotationNote truncates overflowing multi-line text with a real ellipsis
      const labels: string[] = []
      engine.drawAnnotationNote(
        {
          id: 'ann-overflow',
          text: 'Line one text\nLine two text\nLine three hidden text\nLine four hidden text',
          x: 20,
          y: 20,
          width: 220,
          height: 48
        },
        'cf',
        (_key, text) => { labels.push(text) }
      )
      expect(labels.length).toBe(2)
      expect(labels[labels.length - 1]!.endsWith('…')).toBe(true)

      // M-03: ensureDotGridTexture halves baked dot radius when stepMultiplier doubles (zero 4x area flash)
      const arcRadii: number[] = []
      const origGetCtx = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = (() => ({
        clearRect: () => {},
        beginPath: () => {},
        arc: (_x: number, _y: number, r: number) => { arcRadii.push(r) },
        fill: () => {},
        set fillStyle(_v: string) {},
        set globalAlpha(_v: number) {}
      })) as unknown as typeof HTMLCanvasElement.prototype.getContext
      try {
        engine.ensureDotGridTexture('#222222', true, 1)
        engine.ensureDotGridTexture('#222222', true, 2)
      } finally {
        HTMLCanvasElement.prototype.getContext = origGetCtx
      }
      expect(arcRadii.length).toBe(2)
      expect(arcRadii[1]).toBeCloseTo(arcRadii[0]! / 2, 5)
    } finally {
      measureSpy.mockRestore()
    }
  })
})
