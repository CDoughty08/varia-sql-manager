// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { areClear, computeFitCamera } from '../src/renderer/src/ssis-studio/canvas/canvas-overlays'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const perfHooks = vi.hoisted(() => ({
  circleCalls: 0,
  layerClears: 0,
  textResChanges: 0,
  destroyedLayers: 0,
  /** Each rounded box drawn, with the colors that painted it, and each text item. */
  boxes: [] as { x: number; y: number; width: number; height: number; colors: string[] }[],
  circles: [] as { x: number; y: number; radius: number }[],
  /** Each straight line, from where the pen was last put down. */
  lines: [] as { x1: number; y1: number; x2: number; y2: number }[],
  texts: [] as { text: string; visible: boolean; position: { x: number; y: number }; style: { fill: unknown } }[]
}))

vi.mock('pixi.js/unsafe-eval', () => ({}))
vi.mock('pixi.js', () => {
  class Container {
    children: unknown[] = []
    visible = true
    position = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    scale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    addChild(...items: unknown[]) { this.children.push(...items) }
    destroy() { perfHooks.destroyedLayers++ }
  }
  class Graphics extends Container {
    context = this
    clear() { perfHooks.layerClears++; return this }
    rect() { return this }
    private box: typeof perfHooks.boxes[number] | undefined
    private paint(style: unknown) { this.box?.colors.push(typeof style === 'string' ? style : (style as { color: string }).color); return this }
    roundRect(x: number, y: number, width: number, height: number) { perfHooks.boxes.push(this.box = { x, y, width, height, colors: [] }); return this }
    circle(x: number, y: number, radius: number) { this.box = undefined; perfHooks.circleCalls++; perfHooks.circles.push({ x, y, radius }); return this }
    poly() { this.box = undefined; return this }
    fill(style?: unknown) { return this.paint(style) }
    stroke(style?: unknown) { return this.paint(style) }
    private pen = { x: 0, y: 0 }
    moveTo(x: number, y: number) { this.box = undefined; this.pen = { x, y }; return this }
    lineTo(x: number, y: number) { perfHooks.lines.push({ x1: this.pen.x, y1: this.pen.y, x2: x, y2: y }); return this }
    bezierCurveTo() { return this }
    closePath() { return this }
    save() { return this }
    setTransform() { return this }
    path() { return this }
    restore() { return this }
  }
  class Sprite extends Container {
    texture: unknown
    width = 0
    height = 0
    alpha = 1
    roundPixels = false
    constructor(texture?: unknown) { super(); this.texture = texture }
  }
  class TilingSprite extends Sprite {
    tilePosition = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    tileScale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    constructor(opts?: { texture?: unknown; width?: number; height?: number }) {
      super(opts?.texture)
      if (opts?.width !== undefined) this.width = opts.width
      if (opts?.height !== undefined) this.height = opts.height
    }
  }
  class Texture {
    static EMPTY = new Texture()
    destroy() {}
  }
  class ImageSource { constructor(_opts?: unknown) {} }
  class TextStyle {
    fill = ''
    fontSize = 12
    fontWeight = '400'
    constructor(options?: { fontSize?: number; fontWeight?: string }) {
      if (options?.fontSize) this.fontSize = options.fontSize
      if (options?.fontWeight) this.fontWeight = options.fontWeight
    }
    clone() { return new TextStyle({ fontSize: this.fontSize, fontWeight: this.fontWeight }) }
    destroy() {}
  }
  class Text extends Container {
    text = ''
    style: TextStyle
    alpha = 1
    private _res = 1
    get resolution() { return this._res }
    set resolution(v: number) { if (v !== this._res) { perfHooks.textResChanges++; this._res = v } }
    roundPixels: boolean
    anchor = { x: 0, y: 0, set(x: number, y = x) { this.x = x; this.y = y } }
    constructor(options: { text?: string; style: TextStyle; roundPixels: boolean }) {
      super()
      this.text = options.text ?? ''
      this.style = options.style
      this.roundPixels = options.roundPixels
      perfHooks.texts.push(this)
    }
  }
  class Application {
    stage = new Container()
    canvas = document.createElement('canvas')
    ticker = { stop() {} }
    renderer = {
      resolution: 1,
      canvasText: { _activeTextures: {} as Record<string, unknown> },
      resize(w: number, h: number, r: number) { this.resolution = r; void w; void h }
    }
    init() { return Promise.resolve() }
    render() {}
    destroy() {}
  }
  return {
    Application,
    Container,
    Graphics,
    GraphicsPath: class {},
    ImageSource,
    Sprite,
    TilingSprite,
    Text,
    TextStyle,
    Texture,
    CanvasTextMetrics: { measureText: (value: string, style: TextStyle) => ({ width: value.length * 7, fontProperties: { ascent: style.fontSize } }) },
    TexturePool: { clear: vi.fn() }
  }
})

vi.mock('../src/renderer/src/core/windows', () => ({
  observeResize: () => ({ dispose() {} }),
  observeIntersection: () => ({ dispose() {} }),
  windowOf: (node: Node) => node.ownerDocument?.defaultView ?? window,
  windows: { all: () => [], onDidAdopt: vi.fn(() => ({ dispose() {} })) }
}))

import {
  CONTAINER_MIN_HEIGHT,
  CONTAINER_MIN_WIDTH,
  ControlFlowHistory,
  buildControlFlowScene,
  moveNodesLayoutOnly,
  reparentExecutables,
  resolveDropTargetContainer,
  toggleContainerCollapsedLayoutOnly,
  type GraphScopeState
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  DF_CARD_WIDTH,
  DataFlowHistory,
  addDataFlowComponentFromToolbox,
  addDataFlowPath,
  applyPropagationSnapshotToModel,
  buildDataFlowScene,
  deleteDataFlowSelection,
  hitTestDataFlowScene,
  pathPillRoom,
  renameDataFlowComponent,
  type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { heatColor, SsisCanvasEngine, type SsisCanvasColors } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import ColumnLineagePanel from '../src/renderer/src/ssis-studio/canvas/ColumnLineagePanel'
import Toolbox from '../src/renderer/src/ssis-studio/canvas/Toolbox'
import DataFlowToolbox from '../src/renderer/src/ssis-studio/canvas/DataFlowToolbox'
import Minimap from '../src/renderer/src/ssis-studio/canvas/Minimap'
import SchemaPropagationDrawer from '../src/renderer/src/ssis-studio/SchemaPropagationDrawer'
import { computeHeatScore, type SsisNodeHeatMetric } from '../src/shared/ssis-studio/perf'
import type { SsisCanvasLayoutDto, SsisExecutableDto, SsisPrecedenceConstraintDto } from '../src/shared/ssis-studio/graph'
import type {
  SsisColumnTraceDto,
  SsisDataFlowComponentDto,
  SsisDataFlowDiagnosticDto,
  SsisDataFlowPathDto,
  SsisSchemaPropagationPlanDto
} from '../src/shared/ssis-studio/dataflow'

const colors: SsisCanvasColors = {
  isDark: true, canvas: '#141518', dots: '#2a2d35', card: '#1c1e24', cardHeader: '#22252d',
  containerBg: '#181a20', overlay: '#22252d', text: '#e6e8ee', textStrong: '#ffffff',
  muted: '#9aa0ae', border: '#313540', borderStrong: '#434857', accent: '#6e7bf2',
  accentSurface: '#262b4d', textAccent: '#9da7ff', selection: '#232844',
  success: '#34c77b', error: '#f05a5a', warning: '#e6a23c', blue: '#4da3ff', purple: '#a78bfa', teal: '#2dd4bf'
}

function makeTask(id: string, name: string, kind: SsisExecutableDto['kind'] = 'ExecuteSql', parentRef = 'Package'): SsisExecutableDto {
  return {
    id,
    refId: `${parentRef}\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: kind === 'DataFlow' ? 'Microsoft.Pipeline' : 'Microsoft.ExecuteSQLTask',
    kind,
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

function makeContainer(
  id: string,
  name: string,
  children: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[] = [],
  parentRef = 'Package'
): SsisExecutableDto {
  return {
    id,
    refId: `${parentRef}\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: 'STOCK:SEQUENCE',
    kind: 'Sequence',
    isContainer: true,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: children,
    precedenceConstraints: constraints,
    eventHandlers: []
  }
}

function makeConstraint(id: string, fromRefId: string, toRefId: string, scopeRef = 'Package'): SsisPrecedenceConstraintDto {
  return {
    id,
    refId: `${scopeRef}.PrecedenceConstraints[${id}]`,
    dtsId: id,
    objectName: id,
    fromRefId,
    toRefId,
    value: 'Success',
    evalOp: 'Constraint',
    logicalAnd: true,
    disabled: false
  }
}

function makeDfComp(
  id: string,
  name: string,
  role: 'Source' | 'Transform' | 'Destination',
  kind: SsisDataFlowComponentDto['kind'],
  colCount = 2
): SsisDataFlowComponentDto {
  const refId = `Package\\DFT\\${name}`
  return {
    id,
    refId,
    name,
    componentClassId: `Microsoft.${kind}`,
    kind,
    role,
    displayLabel: name,
    inputs: role === 'Source' ? [] : [{ id: `${id}-in`, refId: `${id}-in`, name: `${name} Input`, isErrorOut: false, columnCount: colCount }],
    outputs: role === 'Destination'
      ? []
      : [
          { id: `${id}-out`, refId: `${id}-out`, name: `${name} Output`, isErrorOut: false, columnCount: colCount },
          { id: `${id}-err`, refId: `${id}-err`, name: `${name} Error Output`, isErrorOut: true, columnCount: 2 }
        ],
    columns: Array.from({ length: colCount }, (_, i) => ({
      lineageId: `${id}-${i}`,
      name: `Col_${i}`,
      dataType: 'wstr',
      length: 50,
      formattedType: 'wstr(50)',
      componentId: id,
      componentName: name,
      originComponentId: id,
      originComponentName: name,
      isErrorColumn: false,
      isRenamed: false,
      hasBrokenLineage: false
    }))
  }
}

describe('P1-12 & P1-13: Collapsed container drag + full SSDT Control Flow drag-to-reparent', () => {
  it('P1-12: translates hidden descendants when dragging a collapsed container so expand preserves tight geometry', () => {
    const child = makeTask('{C1}', 'Step 1', 'ExecuteSql', 'Package\\Seq')
    const seq = makeContainer('{S1}', 'Seq', [child])
    const baseLayout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\Seq': { x: 100, y: 100, width: 300, height: 150, collapsed: false },
        'Package\\Seq\\Step 1': { x: 124, y: 146, width: 228, height: 64 }
      },
      annotations: []
    }
    const collapsed = toggleContainerCollapsedLayoutOnly([seq], [], baseLayout, '{S1}')
    expect(collapsed.nodes['Package\\Seq']?.collapsed).toBe(true)

    const moved = moveNodesLayoutOnly([seq], [], collapsed, new Set(['{S1}']), 300, 200)
    expect(moved.nodes['Package\\Seq']?.x).toBe(400)
    expect(moved.nodes['Package\\Seq']?.y).toBe(300)
    // Hidden descendant moved rigidly with the collapsed container!
    expect(moved.nodes['Package\\Seq\\Step 1']?.x).toBe(424)
    expect(moved.nodes['Package\\Seq\\Step 1']?.y).toBe(346)

    // Expanding back keeps container compact (does not stretch back to x=124!)
    const expanded = toggleContainerCollapsedLayoutOnly([seq], [], moved, '{S1}')
    const scene = buildControlFlowScene([seq], [], expanded)
    const placedSeq = scene.nodeById.get('{S1}')!
    const placedChild = scene.nodeById.get('{C1}')!
    expect(placedSeq.x).toBe(400)
    expect(placedSeq.width).toBeLessThanOrEqual(340)
    expect(placedChild.x).toBe(424)
  })

  it('P1-13: reparents root tasks into an expanded container, preserves intra-selection edges, prunes cross-scope edges, and guards cycles', () => {
    const seq = makeContainer('{S1}', 'Stage Seq', [])
    const tA = makeTask('{A}', 'Extract')
    const tB = makeTask('{B}', 'Transform')
    const tC = makeTask('{C}', 'Finalize')
    const edgeAB = makeConstraint('{E1}', tA.refId, tB.refId)
    const edgeBC = makeConstraint('{E2}', tB.refId, tC.refId)
    const layout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\Stage Seq': { x: 400, y: 60, width: 320, height: 200 },
        'Package\\Extract': { x: 40, y: 80, width: 228, height: 64 },
        'Package\\Transform': { x: 40, y: 180, width: 228, height: 64 },
        'Package\\Finalize': { x: 40, y: 280, width: 228, height: 64 }
      },
      annotations: []
    }
    const state: GraphScopeState = { executables: [seq, tA, tB, tC], precedenceConstraints: [edgeAB, edgeBC], layout }
    const scene = buildControlFlowScene(state.executables, state.precedenceConstraints, state.layout)

    // Drag A + B onto Stage Seq (dx = +400, dy = 0)
    const dropTarget = resolveDropTargetContainer(scene, new Set(['{A}', '{B}']), 400, 0, '{A}')
    expect(dropTarget?.reparent).toBe(true)
    expect(dropTarget?.targetContainerId).toBe('{S1}')

    const res = reparentExecutables(state, new Set(['{A}', '{B}']), '{S1}', 400, 0)
    expect(res.reparentedIds).toEqual(['{A}', '{B}'])
    expect(res.state.executables.map(e => e.id)).toEqual(['{S1}', '{C}'])

    const updatedSeq = res.state.executables[0]!
    expect(updatedSeq.executables.map(e => e.refId)).toEqual([
      'Package\\Stage Seq\\Extract',
      'Package\\Stage Seq\\Transform'
    ])
    // Intra-selection edge A->B moved into container with cascaded RefIds!
    expect(updatedSeq.precedenceConstraints).toHaveLength(1)
    expect(updatedSeq.precedenceConstraints[0]!.fromRefId).toBe('Package\\Stage Seq\\Extract')
    expect(updatedSeq.precedenceConstraints[0]!.toRefId).toBe('Package\\Stage Seq\\Transform')
    // Cross-scope edge B->C was pruned!
    expect(res.state.precedenceConstraints).toHaveLength(0)

    // Cycle guard: cannot drop Stage Seq into itself or into a nested child container!
    const nested = makeContainer('{S2}', 'Inner', [], [], 'Package\\Outer')
    const outer = makeContainer('{S0}', 'Outer', [nested])
    const cycleState: GraphScopeState = { executables: [outer], precedenceConstraints: [], layout: { nodes: {}, annotations: [] } }
    expect(reparentExecutables(cycleState, new Set(['{S0}']), '{S0}', 20, 20).reparentedIds).toHaveLength(0)
    expect(reparentExecutables(cycleState, new Set(['{S0}']), '{S2}', 20, 20).reparentedIds).toHaveLength(0)
  })

  it('P1-13: drags child task completely outside parent container to enclosing container or package root and shrinks old parent', () => {
    const t1 = makeTask('{T1}', 'Inside', 'ExecuteSql', 'Package\\Outer\\Inner')
    const t2 = makeTask('{T2}', 'Sibling', 'ExecuteSql', 'Package\\Outer\\Inner')
    const innerEdge = makeConstraint('{CI}', t1.refId, t2.refId, 'Package\\Outer\\Inner')
    const inner = makeContainer('{IN}', 'Inner', [t1, t2], [innerEdge], 'Package\\Outer')
    const outer = makeContainer('{OUT}', 'Outer', [inner])
    const layout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\Outer': { x: 40, y: 40, width: 640, height: 340 },
        'Package\\Outer\\Inner': { x: 80, y: 100, width: 360, height: 220 },
        'Package\\Outer\\Inner\\Inside': { x: 104, y: 146, width: 228, height: 64 },
        'Package\\Outer\\Inner\\Sibling': { x: 104, y: 230, width: 228, height: 64 }
      },
      annotations: []
    }
    const state: GraphScopeState = { executables: [outer], precedenceConstraints: [], layout }
    const scene = buildControlFlowScene(state.executables, state.precedenceConstraints, state.layout)

    // Nudging slightly inside Inner (still overlaps Inner) -> NO reparent!
    expect(resolveDropTargetContainer(scene, new Set(['{T1}']), 20, 0, '{T1}')).toBeUndefined()

    // Dragging completely outside Inner, still inside Outer -> reparents to Outer!
    const toOuter = resolveDropTargetContainer(scene, new Set(['{T1}']), 360, 0, '{T1}')
    expect(toOuter?.reparent).toBe(true)
    expect(toOuter?.targetContainerId).toBe('{OUT}')

    // Dragging completely outside both Inner and Outer -> reparents to package root (null)!
    const toRoot = resolveDropTargetContainer(scene, new Set(['{T1}']), 800, 0, '{T1}')
    expect(toRoot?.reparent).toBe(true)
    expect(toRoot?.targetContainerId).toBeNull()

    const reparentedRoot = reparentExecutables(state, new Set(['{T1}']), null, 800, 0)
    expect(reparentedRoot.state.executables.map(e => e.id)).toEqual(['{OUT}', '{T1}'])
    expect(reparentedRoot.state.executables[1]!.refId).toBe('Package\\Inside')
    // Cross-scope constraint Inside -> Sibling inside Inner was pruned!
    expect(reparentedRoot.state.executables[0]!.executables[0]!.precedenceConstraints).toHaveLength(0)
    // Old parent Inner saved width/height reset so it shrinks cleanly!
    expect(reparentedRoot.state.layout.nodes['Package\\Outer\\Inner']?.width).toBe(CONTAINER_MIN_WIDTH)
    expect(reparentedRoot.state.layout.nodes['Package\\Outer\\Inner']?.height).toBe(CONTAINER_MIN_HEIGHT)
  })
})

describe('P1-18, P1-48, P2-11: DataFlowGraph traces, layout, hit-testing, multi-input wiring & exact save revisions', () => {
  it('P1-18 & P1-48: preserves/prunes traces & diagnostics across mutations, merges addedLayoutNodes, and tracks exact saved revisions', () => {
    const src = makeDfComp('c1', 'Source', 'Source', 'OleDbSource', 2)
    const dst = makeDfComp('c2', 'Dest', 'Destination', 'OleDbDestination', 2)
    const path: SsisDataFlowPathDto = {
      id: 'p1', refId: 'p1', name: 'Src -> Dst', startId: 'c1-out', endId: 'c2-in',
      sourceComponentId: 'c1', sourceOutputId: 'c1-out', sourceOutputName: 'Out',
      targetComponentId: 'c2', targetInputId: 'c2-in', targetInputName: 'In',
      isErrorOutput: false, carriedLineageIds: ['c1-0']
    }
    const trace: SsisColumnTraceDto = {
      lineageId: 'c1-0', columnName: 'Col_0', formattedType: 'wstr(50)',
      originComponentId: 'c1', originComponentName: 'Source',
      upstreamComponentIds: ['c1'], downstreamComponentIds: ['c2'],
      highlightedComponentIds: ['c1', 'c2'], highlightedPathIds: ['p1'], errorBranchPathIds: [],
      highlightedLineageIds: ['c1-0'],
      hops: [
        { componentId: 'c1', componentName: 'Source', componentRole: 'Source', componentKind: 'OleDbSource', hopKind: 'origin', direction: 'selected', lineageId: 'c1-0', columnName: 'Col_0', dataType: 'wstr(50)', isErrorBranch: false },
        { componentId: 'c2', componentName: 'Dest', componentRole: 'Destination', componentKind: 'OleDbDestination', hopKind: 'destination', direction: 'downstream', lineageId: 'c1-0', columnName: 'Col_0', dataType: 'wstr(50)', isErrorBranch: false }
      ],
      diagnostics: []
    }
    const diags: readonly SsisDataFlowDiagnosticDto[] = [
      { code: 'D1', severity: 'warning', message: 'Warn on Dest', componentId: 'c2' }
    ]
    const initial: DataFlowModelState = {
      components: [src, dst],
      paths: [path],
      layout: { nodes: {}, annotations: [] },
      tracesByLineageId: { 'c1-0': trace },
      diagnostics: diags
    }

    // Adding a component preserves tracesByLineageId & diagnostics (never drops to undefined!)
    const added = addDataFlowComponentFromToolbox(initial, 'Sort', { x: 200, y: 100 }, 'Package\\DFT')
    expect(added.state.tracesByLineageId?.['c1-0']).toBeDefined()
    expect(added.state.diagnostics).toHaveLength(1)

    // Renaming updates componentName in traces
    const renamed = renameDataFlowComponent(added.state, 'c1', 'Orders Source')
    expect(renamed.tracesByLineageId?.['c1-0']?.originComponentName).toBe('Orders Source')
    expect(renamed.tracesByLineageId?.['c1-0']?.hops[0]?.componentName).toBe('Orders Source')

    // Deleting c2 prunes c2 from hops and removes diagnostics on c2
    const deleted = deleteDataFlowSelection(renamed, new Set(['c2']), new Set())
    expect(deleted.diagnostics).toHaveLength(0)
    expect(deleted.tracesByLineageId?.['c1-0']?.highlightedComponentIds).toEqual(['c1'])
    expect(deleted.tracesByLineageId?.['c1-0']?.highlightedPathIds).toEqual([])

    // P1-48: applyPropagationSnapshotToModel merges addedLayoutNodes (preserving Blueprint drop placement)
    const afterBp = applyPropagationSnapshotToModel(
      initial,
      { components: [src, dst], paths: [path], tracesByLineageId: {}, diagnostics: [] },
      { 'Package\\DFT\\BP_Node': { x: 520, y: 310, width: DF_CARD_WIDTH, height: 56 } }
    )
    expect(afterBp.layout.nodes['Package\\DFT\\BP_Node']?.x).toBe(520)
    expect(afterBp.layout.nodes['Package\\DFT\\BP_Node']?.y).toBe(310)

    // P1-48: markLogicalSaved(savedRev) records exact persisted revision even if user made another edit during save!
    const hist = new DataFlowHistory(initial)
    hist.pushLogical(added.state)
    const rev1 = hist.logicalRevision
    hist.pushLogical(renamed) // concurrent edit while rev1 save was in flight
    hist.markLogicalSaved(rev1)
    expect(hist.isLogicalDirty).toBe(true) // rev2 is still dirty
    hist.undo() // back to rev1 (the exact saved revision!)
    expect(hist.isLogicalDirty).toBe(false)

    // Same exact-revision guarantee on ControlFlowHistory
    const cfHist = new ControlFlowHistory({
      executables: [], precedenceConstraints: [], eventHandlers: [],
      layout: { schemaVersion: 1, packageName: 'P', seededFromDesignTime: false, controlFlow: { nodes: {}, annotations: [] }, dataFlows: {}, eventHandlers: {} }
    })
    cfHist.pushLogical({ ...cfHist.current, executables: [makeTask('1', 'A')] })
    const cfRev1 = cfHist.logicalRevision
    cfHist.pushLogical({ ...cfHist.current, executables: [makeTask('1', 'A'), makeTask('2', 'B')] })
    cfHist.markLogicalSaved(cfRev1)
    expect(cfHist.isLogicalDirty).toBe(true)
    cfHist.undo()
    expect(cfHist.isLogicalDirty).toBe(false)
  })

  it('P2-11: prevents wrong-output fallback, wires multi-input MergeJoin/UnionAll, prevents tall card & error destination overlaps, and hit-tests midpoint pills', () => {
    const empty: DataFlowModelState = { components: [], paths: [], layout: { nodes: {}, annotations: [] } }
    const s1 = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 40 }, 'Package\\DFT')
    const s2 = addDataFlowComponentFromToolbox(s1.state, 'OleDbSource', { x: 40, y: 200 }, 'Package\\DFT')
    const s3 = addDataFlowComponentFromToolbox(s2.state, 'OleDbSource', { x: 40, y: 360 }, 'Package\\DFT')
    const mj = addDataFlowComponentFromToolbox(s3.state, 'MergeJoin', { x: 400, y: 120 }, 'Package\\DFT')
    const ua = addDataFlowComponentFromToolbox(mj.state, 'UnionAll', { x: 400, y: 320 }, 'Package\\DFT')

    // MergeJoin has 2 distinct inputs (Left & Right) and accepts 2 upstream paths
    expect(mj.created.inputs).toHaveLength(2)
    const mjPath1 = addDataFlowPath(ua.state, s1.created.id, false, mj.created.id, 'Package\\DFT')
    expect(mjPath1.created?.targetInputName).toBe('Merge Join Left Input')
    const mjPath2 = addDataFlowPath(mjPath1.state, s2.created.id, false, mj.created.id, 'Package\\DFT')
    expect(mjPath2.created?.targetInputName).toBe('Merge Join Right Input')

    // UnionAll auto-expands to Input 3 when 3 sources connect!
    const ua1 = addDataFlowPath(mjPath2.state, s1.created.id, false, ua.created.id, 'Package\\DFT')
    const ua2 = addDataFlowPath(ua1.state, s2.created.id, false, ua.created.id, 'Package\\DFT')
    const ua3 = addDataFlowPath(ua2.state, s3.created.id, false, ua.created.id, 'Package\\DFT')
    expect(ua3.created?.targetInputName).toBe('Union All Input 3')

    // No wrong-port fallback (`?? src.outputs[0]`): requesting error output on Sort (no error output) fails cleanly!
    const sort = addDataFlowComponentFromToolbox(ua3.state, 'Sort', { x: 700, y: 100 }, 'Package\\DFT')
    const dest = addDataFlowComponentFromToolbox(sort.state, 'OleDbDestination', { x: 1000, y: 100 }, 'Package\\DFT')
    const badErr = addDataFlowPath(dest.state, sort.created.id, true, dest.created.id, 'Package\\DFT')
    expect(badErr.created).toBeUndefined()

    // Tall cards in the same layer never overlap & two error destinations from the same emitter spread horizontally!
    const tall1 = makeDfComp('t1', 'Tall Source 1', 'Source', 'OleDbSource', 6)
    const tall2 = makeDfComp('t2', 'Tall Source 2', 'Source', 'OleDbSource', 6)
    const errDest1 = makeDfComp('e1', 'Error Log 1', 'Destination', 'FlatFileDestination', 2)
    const errDest2 = makeDfComp('e2', 'Error Log 2', 'Destination', 'FlatFileDestination', 2)
    const errPaths: readonly SsisDataFlowPathDto[] = [
      { id: 'ep1', refId: 'ep1', name: 'Err1', startId: 't1-err', endId: 'e1-in', sourceComponentId: 't1', sourceOutputId: 't1-err', sourceOutputName: 'Long Error Output Name', targetComponentId: 'e1', targetInputId: 'e1-in', targetInputName: 'In', isErrorOutput: true, carriedLineageIds: [] },
      { id: 'ep2', refId: 'ep2', name: 'Err2', startId: 't1-err', endId: 'e2-in', sourceComponentId: 't1', sourceOutputId: 't1-err', sourceOutputName: 'Error 2', targetComponentId: 'e2', targetInputId: 'e2-in', targetInputName: 'In', isErrorOutput: true, carriedLineageIds: [] }
    ]
    const layoutScene = buildDataFlowScene([tall1, tall2, errDest1, errDest2], errPaths, { nodes: {}, annotations: [] })
    const pt1 = layoutScene.componentById.get('t1')!
    const pt2 = layoutScene.componentById.get('t2')!
    expect(pt2.y).toBeGreaterThanOrEqual(pt1.y + pt1.height + 20)

    const pe1 = layoutScene.componentById.get('e1')!
    const pe2 = layoutScene.componentById.get('e2')!
    expect(pe1.x).not.toBe(pe2.x)

    // Midpoint pill hit-testing catches clicks on the wide pill edge (offset 30px from curve centerline)
    const pillScene = buildDataFlowScene(
      [tall1, errDest1],
      [errPaths[0]!],
      {
        nodes: {
          t1: { x: 80, y: 80, width: 248, height: 112 },
          e1: { x: 560, y: 80, width: 248, height: 84 }
        },
        annotations: []
      }
    )
    const placedEp1 = pillScene.pathById.get('ep1')!
    expect(hitTestDataFlowScene(pillScene, placedEp1.mid.x + 30, placedEp1.mid.y)).toEqual({
      kind: 'path',
      pathId: 'ep1'
    })
  })
})

describe('P1-33, P1-34, P2-27: SsisCanvasEngine performance, quantized zoom, engine-side drag, pointer & disposal hygiene', () => {
  it('uses TilingSprite dot grid (0 grid circles), quantized wheel zoom, engine-side drag (0 previewCalls), and clean pointer/disposal behavior', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1400 })
    Object.defineProperty(root, 'clientHeight', { value: 800 })
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1400, bottom: 800, width: 1400, height: 800, x: 0, y: 0, toJSON() {} })
    root.setPointerCapture = () => {}
    root.releasePointerCapture = () => {}
    root.hasPointerCapture = () => false

    const t1 = makeTask('t1', 'Alpha')
    const t2 = makeTask('t2', 'Beta')
    const cfScene = buildControlFlowScene([t1, t2], [], {
      nodes: {
        'Package\\Alpha': { x: 100, y: 100, width: 228, height: 64 },
        'Package\\Beta': { x: 420, y: 100, width: 228, height: 64 }
      },
      annotations: []
    })

    const onSelectNodes = vi.fn()
    const onPreviewDrag = vi.fn()
    const onCommitDrag = vi.fn()
    let selectedNodes: ReadonlySet<string> = new Set(['t1', 't2'])

    const engine = new SsisCanvasEngine({
      root,
      scene: cfScene,
      colors,
      selectedNodes,
      selectedConstraints: new Set(),
      camera: { x: 0, y: 0, scale: 1 },
      interactionMode: 'select',
      onSelectNodes: ids => { selectedNodes = ids; onSelectNodes(ids) },
      onSelectConstraint() {},
      onToggleContainerCollapse() {},
      onPreviewDrag,
      onCommitDrag,
      onConnect() {},
      onDoubleClickNode() {},
      onDoubleClickConstraint() {},
      onCameraChanged() {},
      onFailed() {}
    })

    await Promise.resolve()
    const internals = engine as unknown as { draw(): void }
    internals.draw()

    // Also after a text field had the focus, a press is no reason for the keyboard's ring.
    const focus = vi.spyOn(root, 'focus')

    // 1. P2-27: Stationary middle-click preserves multi-selection!
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 1, clientX: 20, clientY: 20 }))
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, button: 1, clientX: 20, clientY: 20 }))
    expect(onSelectNodes).not.toHaveBeenCalled()
    expect(focus.mock.lastCall).toEqual([{ preventScroll: true, focusVisible: false }])

    // 2. P2-27: pointercancel resets stuck 'grabbing' cursor!
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 1, clientX: 20, clientY: 20 }))
    expect(root.style.cursor).toBe('grabbing')
    root.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 3 }))
    expect(root.style.cursor).toBe('')

    // 3. P2-27: Stationary primary click on one member of a multi-selection narrows to single selection!
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, button: 0, clientX: 120, clientY: 120 }))
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4, button: 0, clientX: 120, clientY: 120 }))
    expect(onSelectNodes).toHaveBeenCalledWith(new Set(['t1']))
    engine.update(cfScene, selectedNodes, new Set(), 'select')
    internals.draw()

    // 4. P1-34: 40-step drag invokes onPreviewDrag ZERO times and commits ONCE on pointerup, with 0 grid circles!
    perfHooks.circleCalls = 0
    perfHooks.layerClears = 0
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 5, button: 0, clientX: 120, clientY: 120 }))
    for (let i = 1; i <= 40; i++) {
      root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 5, buttons: 1, clientX: 120 + i * 2, clientY: 120 + i }))
      internals.draw()
    }
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 5, button: 0, clientX: 200, clientY: 160 }))
    expect(onPreviewDrag).not.toHaveBeenCalled()
    expect(onCommitDrag).toHaveBeenCalledTimes(1)
    expect(onCommitDrag).toHaveBeenCalledWith(80, 40, undefined, new Set(['t1']))
    // Only overlayLayer cleared during drag (1 clear/frame, not 5 layers/frame), and 0 grid circles
    // (at most a couple of port dots before the 4px drag threshold is crossed)!
    expect(perfHooks.circleCalls).toBeLessThanOrEqual(4)
    expect(perfHooks.layerClears).toBeLessThanOrEqual(45)

    // 5. P1-33: Wheel zoom uses quantized resolution buckets (far fewer resolution changes than frames)
    perfHooks.textResChanges = 0
    for (let i = 0; i < 15; i++) {
      const ev = new Event('wheel', { cancelable: true }) as WheelEvent
      Object.defineProperties(ev, {
        ctrlKey: { value: true }, altKey: { value: false }, shiftKey: { value: false }, metaKey: { value: false },
        deltaY: { value: -8 }, deltaX: { value: 0 }, deltaMode: { value: 0 }, clientX: { value: 700 }, clientY: { value: 400 }
      })
      root.dispatchEvent(ev)
      internals.draw()
    }
    // Across 15 small zoom steps, quantized resolution only changes on bucket boundaries (~2-3 buckets * ~4 labels)
    expect(perfHooks.textResChanges).toBeLessThan(30)

    engine.dispose()

    // 6. P2-27 + Path A lazy scene allocation: mid-init disposal allocates zero pre-init layers so nothing leaks,
    // and post-rehydration release/disposal cleans up cleanly without leaking scene objects.
    perfHooks.destroyedLayers = 0
    const midInitEngine = new SsisCanvasEngine({
      root, scene: cfScene, colors, selectedNodes: new Set(), selectedConstraints: new Set(),
      interactionMode: 'select',
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {},
      onCameraChanged() {}, onFailed() {}
    })
    midInitEngine.dispose()
    expect(perfHooks.destroyedLayers).toBe(0)

    const rehydrateEngine = new SsisCanvasEngine({
      root, scene: cfScene, colors, selectedNodes: new Set(), selectedConstraints: new Set(),
      interactionMode: 'select',
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {},
      onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    rehydrateEngine.setActive(false)
    rehydrateEngine.setActive(true)
    await Promise.resolve()
    rehydrateEngine.dispose()
    expect((rehydrateEngine as unknown as { world?: unknown }).world).toBeUndefined()

    raf.mockRestore()
  })

  it('keeps a fitted diagram fitted when the canvas is resized, until the user pans', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    root.setPointerCapture = () => {}
    root.releasePointerCapture = () => {}
    root.hasPointerCapture = () => false
    let width = 1400
    Object.defineProperty(root, 'clientWidth', { get: () => width })
    Object.defineProperty(root, 'clientHeight', { value: 800 })
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: 800, width, height: 800, x: 0, y: 0, toJSON() {} })
    const scene = buildControlFlowScene([makeTask('t1', 'Alpha'), makeTask('t2', 'Beta')], [], {
      nodes: { 'Package\\Alpha': { x: 100, y: 100, width: 228, height: 64 }, 'Package\\Beta': { x: 520, y: 100, width: 228, height: 64 } }, annotations: []
    })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    const resized = (next: number) => { width = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
    resized(1400)
    const visible = () => {
      const camera = engine.getCamera()
      return camera.x + scene.bounds.x * camera.scale >= 0 && camera.x + (scene.bounds.x + scene.bounds.width) * camera.scale <= width
    }
    expect(engine.getCamera().fit).toMatchObject({ width: 1400, height: 800 })
    resized(500)
    expect(visible()).toBe(true)
    expect(engine.getCamera().scale).toBeLessThan(1)
    // A view that remounts starts from this camera and goes on being fitted.
    expect(engine.getCamera().fit).toMatchObject({ width: 500 })

    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 1, clientX: 20, clientY: 20 }))
    root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 3, buttons: 4, clientX: 60, clientY: 20 }))
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, button: 1, clientX: 60, clientY: 20 }))
    const panned = engine.getCamera()
    expect(panned.fit).toBeUndefined()
    resized(900)
    expect(engine.getCamera()).toEqual(panned)
    engine.dispose()
    raf.mockRestore()
  })

  it('marks a container for a drag from the Toolbox as it does for a task that is moved into it', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    root.setPointerCapture = () => {}
    const scene = buildControlFlowScene([{ ...makeTask('box', 'Box'), kind: 'Sequence' as const, isContainer: true }, makeTask('t1', 'Alpha')], [], {
      nodes: { 'Package\\Box': { x: 300, y: 100, width: 340, height: 220 }, 'Package\\Alpha': { x: 20, y: 150, width: 228, height: 64 } }, annotations: []
    })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    /** The boxes on the overlay in the colour that says something is taken. */
    const marks = () => {
      const drawn: number[][] = []
      let box: number[] = []
      const layer: Record<string, unknown> = new Proxy({}, { get: (_, key) => key === 'roundRect' ? (...rect: number[]) => { box = rect; return layer } : key === 'fill' ? (style: { color: string }) => { if (style.color === colors.success) drawn.push(box); return layer } : () => layer })
      const inner = engine as unknown as { overlayLayer: unknown; drawOverlay(c: typeof colors): void }
      inner.overlayLayer = layer
      inner.drawOverlay(colors)
      inner.overlayLayer = undefined
      return drawn
    }
    expect(marks()).toEqual([])
    engine.setDropContainer('box')
    const fromToolbox = marks()
    expect(fromToolbox).toHaveLength(1)
    engine.setDropContainer(null)
    expect(marks()).toEqual([])

    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 0, buttons: 1, clientX: 100, clientY: 180 }))
    root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 3, buttons: 1, clientX: 450, clientY: 210 }))
    expect(marks()).toContainEqual(fromToolbox[0])
    engine.dispose()
    raf.mockRestore()
  })

  it('paints the slowest task of a run red in the Heat Map only when it failed', () => {
    for (const intensity of [1, 60, 30, 5]) {
      const { heatTier } = computeHeatScore(intensity, 100, 'succeeded', true)
      expect(heatColor({ heatTier, status: 'succeeded' }, colors)).not.toBe(colors.error)
    }
    expect(computeHeatScore(100, 100, 'succeeded', true).heatTier).toBe('critical')
    expect(heatColor({ heatTier: 'critical', status: 'succeeded' }, colors)).toBe(colors.warning)
    expect(heatColor({ heatTier: 'critical', status: 'failed' }, colors)).toBe(colors.error)
  })

  it('keeps what runs or is selected in view when a pane opens, and shows the first task a run reaches', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    let height = 800
    Object.defineProperty(root, 'clientWidth', { value: 900 })
    Object.defineProperty(root, 'clientHeight', { get: () => height })
    const at = (y: number) => ({ x: 300, y, width: 228, height: 64 })
    const scene = buildControlFlowScene([makeTask('t1', 'Alpha'), makeTask('t2', 'Beta'), makeTask('t3', 'Gamma')], [], {
      nodes: { 'Package\\Alpha': at(100), 'Package\\Beta': at(600), 'Package\\Gamma': at(1500) }, annotations: []
    })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select', fitTopInset: 48, onSelectNodes() {}, onSelectConstraint() {},
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    const resized = (next: number) => { height = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
    const shows = (y: number) => { const camera = engine.getCamera(); return camera.scale === 1 && camera.y + y >= 0 && camera.y + y + 64 <= height }
    const update = (selected: string[], statuses?: Record<string, 'running' | 'succeeded'>) => engine.update(scene, new Set(selected), new Set(), 'select', statuses)
    const reset = () => { engine.setCamera({ x: 0, y: 0, scale: 1 }, true); resized(800) }

    resized(800)
    resized(400)
    expect(engine.getCamera()).toEqual({ x: 0, y: 0, scale: 1 })
    reset(); update(['t2']); resized(400)
    expect(shows(600)).toBe(true)
    // The running task goes before the selection, and what was out of sight already is left there.
    reset(); update(['t2'], { t1: 'running' }); resized(400)
    expect(shows(100)).toBe(true)
    reset(); update(['t3']); resized(400)
    expect(engine.getCamera()).toEqual({ x: 0, y: 0, scale: 1 })

    update([]); engine.revealNextRunningTask(); update([], { t3: 'running' })
    expect(shows(1500)).toBe(true)
    update([], { t3: 'succeeded', t1: 'running' })
    expect(shows(1500)).toBe(true)
    // Someone who pans while the run starts keeps their view.
    engine.revealNextRunningTask(); engine.setCamera({ x: 0, y: -400, scale: 1 }, true); update([], { t3: 'running' })
    expect(engine.getCamera()).toMatchObject({ y: -400 })
    // Nor does a run that never started, or is over, move it for the next one.
    update([]); engine.revealNextRunningTask(); engine.cancelRunReveal(); update([], { t3: 'running' })
    expect(engine.getCamera()).toMatchObject({ y: -400 })
    engine.dispose()
    raf.mockRestore()
  })

  it.each([1, 1.18])('keeps every task of a loop in view when a run opens the output, at a zoom of %f', async scale => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div'), width = 605
    let height = 695
    Object.defineProperty(root, 'clientWidth', { value: width })
    Object.defineProperty(root, 'clientHeight', { get: () => height })
    const at = (x: number, y: number, w = 228, h = 64) => ({ x, y, width: w, height: h })
    const child = (id: string, name: string) => ({ ...makeTask(id, name), refId: `Package\\Loop\\${name}` })
    const loop = { ...makeTask('loop', 'Loop'), kind: 'ForLoop' as const, isContainer: true, executables: [child('t1', 'Init'), child('t2', 'Score')] }
    const scene = buildControlFlowScene([loop, makeTask('t3', 'Finalize'), makeTask('far', 'Far')], [], { nodes: {
      'Package\\Loop': at(10, 60, 560, 160), 'Package\\Loop\\Init': at(30, 120), 'Package\\Loop\\Score': at(300, 120), 'Package\\Finalize': at(176, 280), 'Package\\Far': at(176, 1500)
    }, annotations: [] })
    const overlays = { top: 48, minimap: { width: 195, height: 150 }, nav: { width: 230, height: 44 } }
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', overlays: () => overlays, onSelectNodes() {}, onSelectConstraint() {},
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    const resized = (next: number) => { height = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
    const update = (statuses?: Record<string, 'running' | 'succeeded'>, selected: string[] = []) => engine.update(scene, new Set(selected), new Set(), 'select', statuses)
    const clear = (id: string) => areClear([scene.nodeById.get(id)!], engine.getCamera(), { width, height }, overlays)
    const own = { x: scale === 1 ? 8 : -30, y: 150, scale }
    resized(695)
    engine.setCamera(own, true)
    resized(408)
    expect(engine.getCamera(), 'without a run').toEqual(own)
    for (const selected of [[], ['t1']]) {
      resized(695)
      engine.setCamera(own, true)
      update(undefined, selected)
      engine.setRunActive(true)
      engine.revealNextRunningTask()
      resized(408)
      const opened = engine.getCamera()
      expect(opened.scale).toBeGreaterThanOrEqual(0.35)
      // The two take turns, and neither moves the diagram.
      const steps: Record<string, 'running' | 'succeeded'>[] = [{ loop: 'running', t1: 'running' }, { loop: 'running', t1: 'succeeded', t2: 'running' }, { loop: 'running', t1: 'running', t2: 'succeeded' }, { loop: 'succeeded', t1: 'succeeded', t2: 'succeeded', t3: 'running' }]
      for (const statuses of steps) {
        update(statuses, selected)
        for (const id of ['t1', 't2', 't3', 'loop']) expect(clear(id), `${id} at ${scale}`).toBe(true)
        expect(engine.getCamera()).toEqual(opened)
      }
      // The output stays open after the run, and may be resized.
      engine.setRunActive(false)
      update({ loop: 'succeeded', t1: 'succeeded', t2: 'succeeded', t3: 'succeeded' }, selected)
      resized(380)
      for (const id of ['t1', 't2', 't3']) expect(clear(id), `${id} after the run`).toBe(true)
      resized(695)
      expect(engine.getCamera()).toEqual(own)
      update()
    }
    // A canvas that cannot hold them all shows the one that runs.
    engine.setRunActive(true)
    update({ t3: 'running' })
    resized(200)
    expect(clear('t3')).toBe(true)
    engine.dispose()
    raf.mockRestore()
  })

  /** The For Loop with two tasks and the task after it, where the auto-layout puts them, in a canvas with the zoom buttons. */
  const loopCanvas = async (size: { width: number; height: number }) => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { get: () => size.width })
    Object.defineProperty(root, 'clientHeight', { get: () => size.height })
    const child = (id: string, name: string) => ({ ...makeTask(id, name), refId: `Package\\Loop\\${name}` })
    const loop = { ...makeTask('loop', 'Loop'), kind: 'ForLoop' as const, isContainer: true, executables: [child('t1', 'Init'), child('t2', 'Score')] }
    const at = (x: number, y: number, width = 228, height = 64) => ({ x, y, width, height })
    const scene = buildControlFlowScene([loop, makeTask('t3', 'Finalize')], [], { nodes: {
      'Package\\Loop': at(60, 60, 560, 186), 'Package\\Loop\\Init': at(84, 142), 'Package\\Loop\\Score': at(368, 142), 'Package\\Finalize': at(60, 322)
    }, annotations: [] })
    const overlays = { top: 48, nav: { width: 229, height: 42 } }
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', overlays: () => overlays, onSelectNodes() {}, onSelectConstraint() {},
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    const resized = (height: number) => { size.height = height; (engine as unknown as { host: { resize(): void } }).host.resize() }
    const hidden = () => ['t1', 't2', 't3'].filter(id => !areClear([scene.nodeById.get(id)!], engine.getCamera(), size, overlays))
    resized(size.height)
    return { engine, scene, resized, hidden, dispose: () => { engine.dispose(); raf.mockRestore() } }
  }

  it.each(['fitted', 'zoomed'])('hides no task under the zoom buttons as a run opens the output in a small window, with a %s diagram', async view => {
    const { engine, resized, hidden, dispose } = await loopCanvas({ width: 414, height: 495 })
    if (view === 'zoomed') engine.setCamera({ x: 0, y: 60, scale: 0.59 }, true)
    const own = engine.getCamera()
    expect(hidden()).toEqual([])
    engine.setRunActive(true)
    engine.revealNextRunningTask()
    resized(208)
    expect(hidden()).toEqual([])
    if (view === 'zoomed') expect(engine.getCamera().scale).toBeGreaterThanOrEqual(0.35)
    engine.setRunActive(false)
    resized(495)
    expect(engine.getCamera()).toEqual(own)
    dispose()
  })

  it.each(['a run that started no task', 'a selection that was cleared'])('zooms back in as a canvas grows part of the way after %s', async reason => {
    const { engine, scene, resized, hidden, dispose } = await loopCanvas({ width: 605, height: 695 }), run = reason.startsWith('a run')
    engine.setCamera({ x: 0, y: 60, scale: 0.98 }, true)
    const select = (...ids: string[]) => engine.update(scene, new Set(ids), new Set(), 'select')
    if (run) engine.setRunActive(true)
    else select('t1', 't2', 't3')
    resized(300)
    const small = engine.getCamera().scale
    expect(small).toBeLessThan(0.9)
    // The view has to come back also while something is selected, with all tasks the run had in view.
    if (run) { engine.setRunActive(false); select('t1') } else select()
    resized(420)
    expect(engine.getCamera().scale).toBeGreaterThan(small)
    expect(hidden()).toEqual([])
    resized(695)
    expect(engine.getCamera().scale).toBe(0.98)
    dispose()
  })

  it('keeps a fitted diagram fitted through a run in a low canvas, and fits it again after a task it had to bring into view', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    let height = 800
    Object.defineProperty(root, 'clientWidth', { value: 1000 })
    Object.defineProperty(root, 'clientHeight', { get: () => height })
    const open = async (count: number) => {
      height = 800
      const ids = Array.from({ length: count }, (_, index) => `t${index}`)
      const scene = buildControlFlowScene(ids.map(id => makeTask(id, id)), [], { nodes: Object.fromEntries(ids.map((id, index) => [`Package\\${id}`, { x: 300, y: 100 + 124 * index, width: 228, height: 64 }])), annotations: [] })
      const engine = new SsisCanvasEngine({
        root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', overlays: () => ({ top: 48 }), onSelectNodes() {}, onSelectConstraint() {},
        onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
      })
      await Promise.resolve()
      const resized = (next: number) => { height = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
      const update = (statuses?: Record<string, 'running' | 'succeeded'>, selected: string[] = []) => engine.update(scene, new Set(selected), new Set(), 'select', statuses)
      const shows = (index: number) => { const { y, scale } = engine.getCamera(), top = y + (100 + 124 * index) * scale; return top >= 0 && top + 64 * scale <= height }
      resized(800)
      return { engine, resized, update, shows }
    }
    for (const [count, low] of [[2, 126], [3, 126], [3, 160]] as const) {
      const { engine, resized, update } = await open(count), opened = engine.getCamera()
      engine.revealNextRunningTask()
      resized(low)
      const fitted = engine.getCamera()
      expect(fitted.fit).toMatchObject({ height: low })
      update({ t0: 'running' })
      expect(engine.getCamera(), `${count} tasks in ${low} px`).toEqual(fitted)
      update({ t0: 'succeeded' })
      resized(800)
      expect(engine.getCamera()).toEqual(opened)
      engine.dispose()
    }
    // Fitted no smaller than names can be read, so the last task is out of view until it runs.
    const { engine, resized, update, shows } = await open(12), opened = engine.getCamera()
    resized(126)
    expect(shows(11)).toBe(false)
    engine.revealNextRunningTask()
    update({ t11: 'running' })
    expect(shows(11)).toBe(true)
    resized(140)
    expect(shows(11)).toBe(true)
    update({ t11: 'succeeded' })
    resized(800)
    expect(engine.getCamera()).toEqual(opened)

    // A view of the user's own comes back too, moved only as far as the task that runs now needs.
    const own = { x: 0, y: 0, scale: 1 }
    engine.setCamera(own, true)
    update({}, ['t0', 't3'])
    resized(300)
    expect(engine.getCamera().scale).toBeLessThan(1)
    engine.revealNextRunningTask()
    update({ t11: 'running' }, ['t0', 't3'])
    resized(800)
    expect(engine.getCamera().scale).toBe(1)
    expect(shows(11)).toBe(true)
    engine.dispose()
    raf.mockRestore()
  })

  it.each(['running', 'selected', 'viewer'] as const)('keeps what is followed (%s) in view as a fitted diagram is fitted to a lower canvas that cuts it off', async followed => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    let height = 650
    Object.defineProperty(root, 'clientWidth', { value: 830 })
    Object.defineProperty(root, 'clientHeight', { get: () => height })
    const at = (index: number) => ({ x: 300, y: 100 + 124 * index, width: 228, height: 64 })
    for (const count of [6, 12]) {
      height = 650
      const ids = Array.from({ length: count }, (_, index) => `t${index}`), last = ids.at(-1)!
      const scene = buildControlFlowScene(ids.map(id => makeTask(id, id)), [], { nodes: Object.fromEntries(ids.map((id, index) => [`Package\\${id}`, at(index)])), annotations: [] })
      const parts = ids.map(id => makeDfComp(id, id, 'Transform', 'Sort'))
      const paths = ids.slice(1).map((id, index) => ({ id: `to-${id}`, refId: `to-${id}`, name: id, sourceComponentId: ids[index]!, targetComponentId: id, isErrorOutput: false, carriedLineageIds: [] }) as unknown as SsisDataFlowPathDto)
      const flow = buildDataFlowScene(parts, paths, { nodes: Object.fromEntries(parts.map((part, index) => [part.refId, at(index)])), annotations: [] })
      const engine = new SsisCanvasEngine({
        root, scene, colors, selectedNodes: new Set(followed === 'selected' ? [last] : []), selectedConstraints: new Set(), interactionMode: 'select', overlays: () => ({ top: 48 }), onSelectNodes() {}, onSelectConstraint() {},
        onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {},
        ...(followed === 'running' ? { nodeExecutionStatuses: { [last]: 'running' as const } } : {}),
        ...(followed === 'viewer' ? { dataFlow: { scene: flow, selectedComponents: new Set(), selectedPaths: new Set(), attachedViewerPathIds: new Set([`to-${last}`]), onSelectComponents() {}, onSelectPath() {} } as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']> } : {})
      })
      await Promise.resolve()
      const resized = (next: number) => { height = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
      const item = followed === 'viewer' ? flow.components.at(-1)! : scene.nodes.at(-1)!
      const shows = () => { const { y, scale } = engine.getCamera(); return y + item.y * scale >= 0 && y + (item.y + item.height) * scale <= height }
      resized(650)
      const opened = engine.getCamera()
      expect(opened.fit).toBeDefined()
      for (const low of [126, 175, 200, 300]) {
        resized(low)
        expect(shows(), `${count} items, ${low} px`).toBe(true)
        resized(650)
        expect(engine.getCamera()).toEqual(opened)
      }
      // From one low size to the next too.
      for (const low of [300, 126, 200]) { resized(low); expect(shows(), `${count} items, on to ${low} px`).toBe(true) }
      engine.dispose()
    }
    raf.mockRestore()
  })

  it.each(['Control Flow', 'Data Flow'])('fits a %s you come back to after the pane changed size', async kind => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    let width = 1400
    Object.defineProperty(root, 'clientWidth', { get: () => width })
    Object.defineProperty(root, 'clientHeight', { value: 800 })
    const place = (x: number) => ({ x, y: 100, width: 228, height: 64 }), dataFlow = kind === 'Data Flow'
    const control = (gap: number) => buildControlFlowScene([makeTask('t1', 'Alpha'), makeTask('t2', 'Beta')], [], { nodes: { 'Package\\Alpha': place(100), 'Package\\Beta': place(100 + gap) }, annotations: [] })
    const data = (gap: number) => {
      const parts = [makeDfComp('1', 'Src', 'Source', 'OleDbSource'), makeDfComp('2', 'Dst', 'Destination', 'OleDbDestination')]
      return buildDataFlowScene(parts, [], { nodes: { [parts[0]!.refId]: place(100), [parts[1]!.refId]: place(100 + gap) }, annotations: [] })
    }
    const mount = async (camera?: ReturnType<SsisCanvasEngine['getCamera']>) => {
      const flow = { scene: data(420), selectedComponents: new Set<string>(), selectedPaths: new Set<string>(), onSelectComponents() {}, onSelectPath() {} }
      const engine = new SsisCanvasEngine({
        root, scene: control(420), colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
        onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {},
        ...(dataFlow ? { dataFlow: flow as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']> } : {})
      })
      if (camera) engine.setCamera(camera)
      await Promise.resolve()
      return engine
    }
    const engine = await mount()
    const resized = (next: number) => { width = next; (engine as unknown as { host: { resize(): void } }).host.resize() }
    const show = (gap: number) => dataFlow ? engine.updateDataFlow(data(gap), new Set(), new Set(), null, null, 'select') : engine.update(control(gap), new Set(), new Set(), 'select')
    resized(1400)
    const fitted = engine.getCamera()
    expect(fitted.fit).toMatchObject({ width: 1400 })
    show(1_900)
    engine.zoomToFit()
    resized(500)
    engine.setCamera(fitted)
    show(420)
    const back = engine.getCamera()
    expect(back.fit).toMatchObject({ width: 500 })
    expect(back.x + 100 * back.scale).toBeGreaterThanOrEqual(0)
    expect(back.x + (520 + 228) * back.scale).toBeLessThanOrEqual(500)

    // The diagram that is shown already, with a camera from before the resize, needs no update to be fitted.
    engine.setCamera(fitted)
    expect(engine.getCamera()).toEqual(back)
    engine.dispose()

    // Nor does a canvas that opens with that camera.
    const reopened = await mount(fitted)
    expect(reopened.isReady()).toBe(true)
    expect(reopened.getCamera()).toEqual(back)
    reopened.dispose()
    raf.mockRestore()
  })

  it.each(['Control Flow', 'Data Flow'])('shows an empty %s at 100% whatever its size, and leaves the zoom alone once it has its first item', async kind => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    let width = 700
    Object.defineProperty(root, 'clientWidth', { get: () => width })
    Object.defineProperty(root, 'clientHeight', { value: 420 })
    const none = { nodes: {}, annotations: [] }, note = { id: 'n1', text: 'Note', x: 900, y: 700, width: 300, height: 80 }
    const flow = kind === 'Data Flow' ? { scene: buildDataFlowScene([], [], none), selectedComponents: new Set<string>(), selectedPaths: new Set<string>(), onSelectComponents() {}, onSelectPath() {} } : undefined
    const engine = new SsisCanvasEngine({
      root, scene: buildControlFlowScene([], [], none), colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {},
      ...(flow ? { dataFlow: flow as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']> } : {})
    })
    await Promise.resolve()
    const resized = (next: number) => { width = next; (engine as unknown as { host: { resize(): void } }).host.resize(); return engine.getCamera().scale }
    const show = (executables: Parameters<typeof buildControlFlowScene>[0], components: Parameters<typeof buildDataFlowScene>[0], layout: Parameters<typeof buildControlFlowScene>[2]) => flow
      ? engine.updateDataFlow(buildDataFlowScene(components, [], layout), new Set(), new Set(), null, null, 'select')
      : engine.update(buildControlFlowScene(executables, [], layout), new Set(), new Set(), 'select')
    expect([resized(700), resized(460), resized(290)]).toEqual([1, 1, 1])
    engine.zoomToFit()
    expect([resized(200), resized(290)]).toEqual([1, 1])
    show([makeTask('t1', 'Alpha')], [makeDfComp('1', 'Src', 'Source', 'OleDbSource')], none)
    expect([engine.getCamera().scale, resized(200)]).toEqual([1, 1])
    // Annotations alone are content to fit.
    show([], [], { nodes: {}, annotations: [note, { ...note, id: 'n2', x: 0, y: 0 }] })
    engine.zoomToFit()
    expect(engine.getCamera().scale).toBeLessThan(1)
    expect(engine.getCamera().fit).toBeDefined()
    engine.dispose()
    raf.mockRestore()
  })

  it('lets go of the port a connector was dragged from, and brings lost content back on Reset Zoom', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    root.setPointerCapture = () => {}
    root.releasePointerCapture = () => {}
    root.hasPointerCapture = () => false
    Object.defineProperty(root, 'clientWidth', { value: 900 })
    Object.defineProperty(root, 'clientHeight', { value: 600 })
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, x: 0, y: 0, toJSON() {} })
    const scene = buildControlFlowScene([makeTask('t1', 'Alpha')], [], { nodes: { 'Package\\Alpha': { x: 100, y: 100, width: 228, height: 64 } }, annotations: [] })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {},
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    ;(engine as unknown as { host: { resize(): void } }).host.resize()
    const port = scene.nodeById.get('t1')!.outputPort
    const lit = () => (engine as unknown as { hoveredPort: unknown }).hoveredPort
    const pointer = (type: string, x: number, y: number, buttons: number) => root.dispatchEvent(new PointerEvent(type, { pointerId: 4, button: 0, buttons, clientX: x, clientY: y }))
    const dragConnector = () => {
      pointer('pointermove', port.x, port.y, 0)
      expect(lit()).toEqual({ nodeId: 't1', port: 'out' })
      pointer('pointerdown', port.x, port.y, 1)
      pointer('pointermove', 600, 400, 1)
    }
    dragConnector()
    expect(engine.cancelInteraction()).toBe(true)
    expect(lit()).toBeNull()
    dragConnector()
    pointer('pointerup', 600, 400, 0)
    expect(lit()).toBeNull()

    engine.setCamera({ x: -3_000, y: -3_000, scale: 0.5 })
    engine.resetZoom()
    const camera = engine.getCamera()
    expect(camera.scale).toBe(1)
    expect(100 + camera.x).toBeGreaterThan(0)
    expect(100 + camera.y).toBeGreaterThan(0)
    expect(164 + camera.y).toBeLessThan(600)
    engine.dispose()
    raf.mockRestore()
  })

  it('centres a container header on its toggle, and fits clear of the minimap', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 900 })
    Object.defineProperty(root, 'clientHeight', { value: 600 })
    const child = makeTask('t1', 'Inside', 'ExecuteSql', 'Package\\Batch'), batch = { ...makeContainer('s1', 'Batch', [child]), propertyExpressions: [{ name: 'Description', expression: '"x"' }] }
    let minimap: { width: number; height: number } | undefined
    const box = { x: 100, y: 100, width: 900, height: 560 }, inside = { x: 140, y: 170, width: 228, height: 64 }
    const placed = (collapsed: boolean) => buildControlFlowScene([batch], [], { nodes: { [batch.refId]: { ...box, collapsed }, [child.refId]: inside }, annotations: [] })
    const engine = new SsisCanvasEngine({
      root, scene: placed(false), colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select', overlays: () => ({ top: 0, minimap }), onSelectNodes() {},
      onSelectConstraint() {}, onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    const labels = vi.spyOn(engine as unknown as { labelTop(middle: number, style: { fontSize: number }): number }, 'labelTop')
    for (const collapsed of [false, true]) {
      const scene = placed(collapsed), toggle = scene.nodeById.get('s1')!.collapseButtonRect!
      engine.update(scene, new Set(), new Set(), 'select')
      labels.mockClear()
      ;(engine as unknown as { draw(): void }).draw()
      // The title and the expression badge, and the number of tasks once the container is collapsed.
      expect(labels.mock.calls.map(([middle]) => middle)).toEqual(Array(collapsed ? 3 : 2).fill(toggle.y + toggle.height / 2))
      for (const [index, [middle, style]] of labels.mock.calls.entries()) expect(labels.mock.results[index]!.value + style.fontSize - style.fontSize * 0.7 / 2).toBeCloseTo(middle)
    }

    engine.update(placed(false), new Set(), new Set(), 'select')
    const right = () => { engine.zoomToFit(); const camera = engine.getCamera(); return camera.x + 1000 * camera.scale }
    const bottom = () => { const camera = engine.getCamera(); return camera.y + 660 * camera.scale }
    expect(right() > 900 - 200 && bottom() > 600 - 160).toBe(true)
    minimap = { width: 200, height: 160 }
    expect(right() > 900 - 200 && bottom() > 600 - 160).toBe(false)
    engine.dispose()
    raf.mockRestore()
  })

  it('never fades a selected component or path while a column is traced', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1400 })
    Object.defineProperty(root, 'clientHeight', { value: 800 })
    const [src, mid, end] = [makeDfComp('1', 'Src', 'Source', 'OleDbSource'), makeDfComp('2', 'Mid', 'Transform', 'Sort'), makeDfComp('3', 'End', 'Transform', 'Sort')]
    const path = (id: string, from: typeof src, to: typeof src) => ({ id, refId: id, name: id, sourceComponentId: from.id, targetComponentId: to.id, isErrorOutput: false, carriedLineageIds: [] }) as unknown as Parameters<typeof buildDataFlowScene>[1][number]
    const paths = [path('p1', src, mid), path('p2', mid, end)]
    const scene = buildDataFlowScene([src, mid, end], paths, { nodes: Object.fromEntries([src, mid, end].map((comp, index) => [comp.refId, { x: 60 + index * 420, y: 100, width: 228, height: 90 }])), annotations: [] })
    const trace = { highlightedComponentIds: ['1'], highlightedPathIds: [], highlightedLineageIds: ['10'] } as unknown as SsisColumnTraceDto
    const engine = new SsisCanvasEngine({
      root, scene: buildControlFlowScene([], [], { nodes: {}, annotations: [] }), colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select',
      dataFlow: { scene, selectedComponents: new Set(['2']), selectedPaths: new Set(['p2']), activeLineage: trace, selectedLineageId: '10', onSelectComponents() {}, onSelectPath() {} } as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']>,
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    type Draw = (item: { readonly id: string }, selected: boolean, lit: boolean, dimmed: boolean) => void
    const drawing = engine as unknown as { draw(): void; drawDataFlowCard: Draw; drawDataFlowPath: Draw }
    const cards = vi.spyOn(drawing, 'drawDataFlowCard'), lines = vi.spyOn(drawing, 'drawDataFlowPath')
    drawing.draw()
    const faded = (calls: readonly Parameters<Draw>[]) => Object.fromEntries(calls.map(([item, , , dimmed]) => [item.id, dimmed]))
    expect(faded(cards.mock.calls)).toEqual({ 1: false, 2: false, 3: true })
    expect(faded(lines.mock.calls)).toEqual({ p1: true, p2: false })
    engine.dispose()
    raf.mockRestore()
  })

  /** Two components with a path between them, `gap` apart, and what the engine drew of it. */
  const dataFlowCanvas = async (gap: number, size: { width: number; height: number }, camera?: { x: number; y: number; scale: number }, onSelectPath: (id: string | null) => void = () => {}) => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { get: () => size.width })
    Object.defineProperty(root, 'clientHeight', { get: () => size.height })
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: size.width, bottom: size.height, ...size, x: 0, y: 0, toJSON() {} })
    const parts = [makeDfComp('1', 'Src', 'Source', 'OleDbSource'), makeDfComp('2', 'Dst', 'Destination', 'OleDbDestination')] as const
    const path = { id: 'p1', refId: 'p1', name: 'p1', sourceComponentId: '1', targetComponentId: '2', isErrorOutput: false, carriedLineageIds: [] } as unknown as SsisDataFlowPathDto
    const sceneAt = (y: number) => buildDataFlowScene(parts, [path], { nodes: { [parts[0].refId]: { x: 100, y, width: 228, height: 90 }, [parts[1].refId]: { x: 328 + gap, y, width: 228, height: 90 } }, annotations: [] })
    const engine = new SsisCanvasEngine({
      root, scene: buildControlFlowScene([], [], { nodes: {}, annotations: [] }), colors, selectedNodes: new Set(), selectedConstraints: new Set(), ...(camera ? { camera } : {}), interactionMode: 'select',
      overlays: () => ({ top: 48, bar: 40 }),
      dataFlow: { scene: sceneAt(100), selectedComponents: new Set(), selectedPaths: new Set(), onSelectComponents() {}, onSelectPath } as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']>,
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    return {
      engine, sceneAt, root,
      resized: (height: number) => { size.height = height; (engine as unknown as { host: { resize(): void } }).host.resize() },
      draw: () => { for (const list of [perfHooks.boxes, perfHooks.circles, perfHooks.lines]) list.length = 0; (engine as unknown as { draw(): void }).draw(); return { boxes: [...perfHooks.boxes], circles: [...perfHooks.circles], lines: [...perfHooks.lines], texts: perfHooks.texts.filter(text => text.visible) } },
      dispose: () => { engine.dispose(); raf.mockRestore() }
    }
  }

  it('shows a completed Windows count only on its original path when another flow repeats a name', async () => {
    perfHooks.texts.length = 0
    const { engine, sceneAt, draw, dispose } = await dataFlowCanvas(64, { width: 1000, height: 600 }, { x: 10, y: 20, scale: 1 })
    try {
      const shown = (pathId: string) => {
        engine.updateDataFlow(sceneAt(200), new Set(), new Set(), null, null, 'select', {
          p1: { pathId, pathName: 'p1', sourceName: 'Src', destName: 'Dst', rows: 300_000, active: false }
        })
        return draw().texts.some(item => item.text === '300,000 rows')
      }
      expect(shown('Package\\Other.Paths[p1]')).toBe(false)
      expect(shown('p1')).toBe(true)
    } finally { dispose() }
  })

  it.each([['60,000 rows', { p1: { rows: 60_000, active: false } }], ['Data Viewer', {}]])('draws the "%s" label of a short path clear of both components, where a click selects the path', async (label, rowCounts) => {
    perfHooks.texts.length = 0
    const onSelectPath = vi.fn(), focus = vi.spyOn(HTMLElement.prototype, 'focus')
    const { engine, sceneAt, root, draw, dispose } = await dataFlowCanvas(64, { width: 1000, height: 600 }, { x: 10, y: 20, scale: 1 }, onSelectPath)
    const scene = sceneAt(200)
    engine.updateDataFlow(scene, new Set(), new Set(), null, null, 'select', rowCounts as never, undefined, new Set(['p1']))
    const { boxes, circles, lines, texts } = draw()
    const text = texts.find(item => item.text === label)!
    expect(text, texts.map(item => item.text).join(', ')).toBeDefined()
    const pill = boxes.find(box => box.height === 18 && text.position.x >= box.x && text.position.x <= box.x + box.width && text.position.y >= box.y && text.position.y <= box.y + box.height)!
    expect(pill.width).toBeGreaterThan(scene.components[1]!.x - scene.components[0]!.x - scene.components[0]!.width)
    for (const component of scene.components) {
      expect(pill.x + pill.width <= component.x || pill.x >= component.x + component.width || pill.y + pill.height <= component.y || pill.y >= component.y + component.height, component.id).toBe(true)
    }
    // The dot of the viewer, left of the text, and the line to the path the label had to leave.
    const middle = pill.y + pill.height / 2, { mid } = scene.paths[0]!
    expect(circles).toContainEqual({ x: pill.x + 10, y: middle, radius: 3 })
    expect(middle).not.toBe(mid.y)
    expect(lines).toContainEqual({ x1: mid.x, y1: mid.y, x2: mid.x, y2: middle < mid.y ? pill.y + pill.height : pill.y })
    // Over the end of a component, which is under or above the label and not behind it.
    const at = { clientX: 10 + pill.x + 4, clientY: 20 + pill.y + 9, bubbles: true }
    expect(engine.hitTestDataFlowClient(at.clientX, at.clientY)).toEqual({ kind: 'path', pathId: 'p1' })
    root.setPointerCapture = root.releasePointerCapture = () => {}
    root.hasPointerCapture = () => false
    root.dispatchEvent(new PointerEvent('pointermove', { ...at, pointerId: 1 }))
    expect(root.style.cursor).toBe('pointer')
    for (const button of [0, 2]) {
      onSelectPath.mockClear()
      root.dispatchEvent(new PointerEvent('pointerdown', { ...at, pointerId: 1, button, buttons: button || 1 }))
      expect(onSelectPath, `button ${button}`).toHaveBeenLastCalledWith('p1')
    }
    expect(focus.mock.calls).toEqual([[{ preventScroll: true, focusVisible: false }]])
    focus.mockRestore()
    dispose()
  })

  it('keeps the selection of a Data Flow, or else the components of its Data Viewer, in view when a pane opens', async () => {
    const start = { x: 0, y: 0, scale: 1 }
    const { engine, sceneAt, resized, dispose } = await dataFlowCanvas(200, { width: 1000, height: 800 }, start)
    const opens = (selected: string[], viewers: string[]) => {
      engine.updateDataFlow(sceneAt(600), new Set(selected), new Set(), null, null, 'select', undefined, undefined, new Set(viewers))
      engine.setCamera(start, true)
      resized(800)
      resized(400)
      const camera = engine.getCamera()
      return camera.y + 600 >= 0 && camera.y + 600 + 90 <= 400
    }
    resized(800)
    expect(opens([], [])).toBe(false)
    expect(engine.getCamera()).toEqual(start)
    expect(opens(['2'], [])).toBe(true)
    expect(opens([], ['p1'])).toBe(true)
    dispose()
  })

  it.each([[605, 661, 374], [414, 461, 174]])('keeps a running Data Flow in view with nothing selected and no viewer, %i px wide from %i to %i px', async (width, before, low) => {
    // As it opens: at 102%, both components a little cut off in the narrow canvas.
    const start = { x: width === 414 ? -130 : 0, y: 0, scale: 1.02 }, { engine, sceneAt, resized, dispose } = await dataFlowCanvas(64, { width, height: before }, start)
    const scene = sceneAt(before - 180)
    engine.updateDataFlow(scene, new Set(), new Set(), null, null, 'select')
    resized(before)
    engine.setCamera(start, true)
    const shown = () => {
      const { x, y, scale } = engine.getCamera(), { height } = engine.getViewportSize()
      return scene.components.every(item => x + item.x * scale >= 0 && y + item.y * scale >= 0 && x + (item.x + item.width) * scale <= width && y + (item.y + item.height) * scale <= height)
    }
    resized(low)
    expect(engine.getCamera(), 'without a run').toEqual(start)
    resized(before)
    engine.setRunActive(true)
    resized(low)
    expect(shown()).toBe(true)
    expect(engine.getCamera().scale).toBeGreaterThanOrEqual(0.35)
    // The run ends long before its output is closed, which then may take several steps.
    engine.setRunActive(false)
    resized(low - 20)
    expect(shown()).toBe(true)
    resized(before)
    expect(engine.getCamera()).toEqual(start)
    dispose()
  })

  it('draws the labels of two paths between the same components clear of each other', async () => {
    perfHooks.texts.length = 0
    const { engine, sceneAt, draw, dispose } = await dataFlowCanvas(64, { width: 1000, height: 600 }, { x: 10, y: 20, scale: 1 })
    const parts = sceneAt(200).components
    const paths = ['p1', 'p2'].map(id => ({ id, refId: id, name: id, sourceComponentId: '1', targetComponentId: '2', isErrorOutput: false, carriedLineageIds: [] }) as unknown as SsisDataFlowPathDto)
    const scene = buildDataFlowScene(parts.map(part => part.component), paths, { nodes: Object.fromEntries(parts.map(part => [part.component.refId, { x: part.x, y: part.y, width: part.width, height: part.height }])), annotations: [] })
    engine.updateDataFlow(scene, new Set(), new Set(), null, null, 'select', { p1: { rows: 60_000, active: false }, p2: { rows: 70_000, active: false } } as never)
    const { boxes, texts } = draw()
    const pill = (label: string) => { const { x, y } = texts.find(item => item.text === label)!.position; return boxes.find(box => box.height === 18 && x > box.x && x < box.x + box.width && y >= box.y && y <= box.y + box.height)! }
    const one = pill('60,000 rows'), two = pill('70,000 rows')
    expect(Math.min(one.x + one.width, two.x + two.width), 'one above the other').toBeGreaterThan(Math.max(one.x, two.x))
    expect(one.y + one.height <= two.y || two.y + two.height <= one.y, JSON.stringify([one, two])).toBe(true)
    dispose()
  })

  it('zooms out to keep a Data Viewer path and its row count in view in a low canvas, and back in after', async () => {
    const start = { x: 10, y: 60, scale: 0.85 }
    const { engine, sceneAt, resized, dispose } = await dataFlowCanvas(100, { width: 605, height: 500 }, start)
    const scene = sceneAt(100), items = [...scene.components, ...pathPillRoom(scene)]
    engine.updateDataFlow(scene, new Set(), new Set(['p1']), null, null, 'select', undefined, undefined, new Set(['p1']))
    resized(500)
    engine.setCamera(start, true)
    resized(126)
    const camera = engine.getCamera()
    for (const item of items) {
      expect(camera.x + item.x * camera.scale).toBeGreaterThanOrEqual(0)
      expect(camera.x + (item.x + item.width) * camera.scale).toBeLessThanOrEqual(605)
      expect(camera.y + item.y * camera.scale).toBeGreaterThanOrEqual(40)
      expect(camera.y + (item.y + item.height) * camera.scale).toBeLessThanOrEqual(126)
    }
    expect(camera.scale).toBeLessThan(0.85)
    resized(500)
    expect(engine.getCamera()).toEqual(start)
    // A zoom of the user's own stays.
    resized(126)
    engine.setCamera({ x: 5, y: 45, scale: 0.4 }, true)
    resized(500)
    expect(engine.getCamera()).toEqual({ x: 5, y: 45, scale: 0.4 })
    dispose()
  })

  it('gives an earlier view back only to its own Data Flow, also after a visit to another one', async () => {
    const start = { x: 10, y: 60, scale: 0.85 }, size = { width: 605, height: 500 }
    const { engine, sceneAt, resized, dispose } = await dataFlowCanvas(100, size, start)
    const load = (y: number, viewer = true) => engine.updateDataFlow(sceneAt(y), new Set(), new Set(), null, null, 'select', undefined, undefined, new Set(viewer ? ['p1'] : []))
    const showsAt = (y: number) => { const camera = engine.getCamera(), top = camera.y + y * camera.scale; return top >= 0 && top + 90 * camera.scale <= size.height }
    load(100)
    resized(500)
    engine.setCamera(start, true)
    resized(126)
    const left = engine.getCamera()
    expect(left.scale).toBeLessThan(0.85)

    // Another task, fitted as it is first shown, then edited, so that no refit hides whose view comes back.
    load(2_000, false)
    engine.zoomToFit(false)
    load(2_030, false)
    resized(500)
    expect(showsAt(2_030)).toBe(true)

    // Back in the first one: the pane that made it smaller was closed meanwhile. Its diagram is loaded after its camera.
    engine.setCamera(left, false)
    load(100)
    expect(engine.getCamera()).toEqual(start)

    // With the pane still open it stays small until the pane closes.
    resized(126)
    const small = engine.getCamera()
    load(2_030, false)
    engine.setCamera({ x: 0, y: -1_900, scale: 1 }, false)
    engine.setCamera(small, false)
    load(100)
    expect(engine.getCamera()).toEqual(small)
    resized(500)
    expect(engine.getCamera()).toEqual(start)
    dispose()

    // The same for a canvas that is mounted again.
    const again = await dataFlowCanvas(100, { width: 605, height: 500 }, small)
    again.resized(500)
    expect(again.engine.getCamera()).toEqual(start)
    again.dispose()
  })

  it('is no smaller after a size the canvas only passes through', async () => {
    const start = { x: 10, y: 60, scale: 0.93 }, size = { width: 605, height: 374 }
    const { engine, sceneAt, resized, dispose } = await dataFlowCanvas(64, size, start)
    const scene = sceneAt(100), items = [...scene.components, ...pathPillRoom(scene)]
    const show = (selected: string[]) => engine.updateDataFlow(scene, new Set(selected), new Set(), null, null, 'select', undefined, undefined, new Set(['p1']))
    const to = (width: number, height: number) => { size.width = width; resized(height); return engine.getCamera() }
    show([])
    to(605, 374)
    engine.setCamera(start, true)
    const direct = to(486, 174)
    engine.setCamera(start, true)
    to(605, 374)
    engine.setCamera(start, true)
    expect(to(261, 174).scale).toBeLessThan(0.5)
    expect(to(486, 174)).toEqual(direct)
    const closed = to(486, 461)
    expect(closed.scale).toBeGreaterThan(0.7)
    for (const item of items) {
      expect(closed.x + item.x * closed.scale).toBeGreaterThanOrEqual(0)
      expect(closed.x + (item.x + item.width) * closed.scale).toBeLessThanOrEqual(486)
    }
    expect(to(605, 461)).toEqual(start)
    dispose()
  })

  it('fits a Data Flow in a low canvas around its items, clear of the selection bar', async () => {
    const { engine, sceneAt, resized, dispose } = await dataFlowCanvas(200, { width: 1000, height: 126 })
    const scene = sceneAt(100)
    engine.updateDataFlow(scene, new Set(), new Set(), null, null, 'select')
    resized(126)
    engine.zoomToFit()
    const camera = engine.getCamera(), top = Math.min(...scene.components.map(item => item.y)), bottom = Math.max(...scene.components.map(item => item.y + item.height))
    expect(camera.y + top * camera.scale).toBeGreaterThanOrEqual(40)
    expect(camera.y + bottom * camera.scale).toBeLessThanOrEqual(126)
    // The margins of the scene's bounds would leave less than this.
    expect(camera.scale).toBeGreaterThan((126 - 40) / scene.bounds.height)
    dispose()
  })

  it.each([137, 187, 199])('fits a comparison under its legend and as large as that leaves, in a canvas %d px high', async height => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperties(root, { clientWidth: { value: 520 }, clientHeight: { value: height } })
    const at = (x: number, y: number) => ({ x, y, width: 228, height: 64 })
    const scene = buildControlFlowScene([makeTask('t1', 'Alpha'), makeTask('t2', 'Beta')], [], { nodes: { 'Package\\Alpha': at(100, 100), 'Package\\Beta': at(300, 320) }, annotations: [] })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'pan', fitTight: true, overlays: () => ({ top: 34, bar: 34 }), onSelectNodes() {}, onSelectConstraint() {},
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    engine.zoomToFit()
    const camera = engine.getCamera(), tops = scene.nodes.map(node => camera.y + node.y * camera.scale), ends = scene.nodes.map(node => camera.y + (node.y + node.height) * camera.scale)
    expect(Math.min(...tops)).toBeGreaterThanOrEqual(34)
    expect(Math.max(...ends)).toBeLessThanOrEqual(height)
    // With the margin a designer leaves around its diagram, names would be harder to read.
    if (height > 180) {
      expect(camera.scale).toBeGreaterThan(computeFitCamera(scene.bounds, 520, height, { top: 34 }).scale * 1.1)
      // It still leaves a little around the cards, 8 on each side at full size.
      expect(camera.scale).toBeCloseTo(computeFitCamera({ x: 92, y: 92, width: 444, height: 300 }, 520, height, { top: 34 }).scale)
    }
    engine.dispose()
    raf.mockRestore()
  })

  it('draws the Heat Map badge in the color of the outcome, on cards of every height', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    perfHooks.texts.length = 0
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1600 })
    Object.defineProperty(root, 'clientHeight', { value: 900 })
    const inner = makeTask('t4', 'Inner', 'ExecuteSql', 'Package\\Group')
    const at = (x: number, height: number) => ({ x, y: 100, width: 300, height })
    const scene = buildControlFlowScene([makeTask('t1', 'Slow'), makeTask('t2', 'Broken'), makeTask('t3', 'Low'), makeContainer('c1', 'Group', [inner])], [], {
      nodes: { 'Package\\Slow': at(20, 64), 'Package\\Broken': at(360, 64), 'Package\\Low': at(700, 44), 'Package\\Group': { x: 20, y: 300, width: 500, height: 220 }, 'Package\\Group\\Inner': { x: 60, y: 380, width: 300, height: 64 } }, annotations: []
    })
    const metric = (nodeId: string, durationMs: number, status: string): SsisNodeHeatMetric => ({ nodeId, durationMs, durationShare: 1, intensity: 1, heatTier: 'critical', isCriticalPath: false, executionCount: 1, status })
    const engine = new SsisCanvasEngine({
      root, scene, colors, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select', onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
      onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    })
    await Promise.resolve()
    ;(engine as unknown as { host: { resize(): void } }).host.resize()
    // A failure of an earlier iteration: the last one, which the figures are from, succeeded.
    engine.update(scene, new Set(), new Set(), 'select', { t1: 'succeeded', t2: 'failed', t3: 'succeeded', c1: 'failed' }, undefined, undefined, {
      t1: metric('t1', 1_001, 'succeeded'), t2: metric('t2', 2_002, 'succeeded'), t3: metric('t3', 3_003, 'succeeded'), c1: metric('c1', 4_004, 'failed')
    })
    perfHooks.boxes.length = 0
    ;(engine as unknown as { draw(): void }).draw()
    const boxesOf = (id: string) => {
      const node = scene.nodes.find(item => item.id === id)!
      return { node, boxes: perfHooks.boxes.filter(box => box.x >= node.x - 3 && box.x + box.width <= node.x + node.width + 3 && box.y >= node.y - 3 && box.y + box.height <= node.y + node.height + 3) }
    }
    const badge = (id: string, duration: string) => {
      const { node, boxes } = boxesOf(id), text = perfHooks.texts.find(item => item.visible && item.text === duration)!
      expect(text, `${id}: ${perfHooks.texts.map(item => item.text).join(', ')}`).toBeDefined()
      const box = boxes.find(item => item.height === 16 && text.position.x > item.x && text.position.x < item.x + item.width && text.position.y >= item.y && text.position.y < item.y + item.height)!
      expect(box, id).toBeDefined()
      expect(text.style.fill).toBe(box.colors[0])
      return { color: box.colors[0], middle: box.y + 8 - node.y }
    }
    expect(badge('t1', '1.00s')).toEqual({ color: colors.warning, middle: 42 })
    expect(badge('t3', '3.00s')).toEqual({ color: colors.warning, middle: 22 })
    expect(badge('c1', '4.00s').color).toBe(colors.error)
    // The card of what failed is red all over, whatever its figures say.
    const card = (id: string) => { const { node, boxes } = boxesOf(id); return boxes.filter(box => box.width >= node.width - 2).flatMap(box => box.colors) }
    expect(card('t2')).toContain(colors.error)
    expect(card('t2')).not.toContain(colors.warning)
    expect(card('t1')).toContain(colors.warning)
    engine.update(scene, new Set(), new Set(), 'select', { c1: 'failed' }, undefined, undefined, { c1: metric('c1', 4_004, 'succeeded') })
    perfHooks.boxes.length = 0
    ;(engine as unknown as { draw(): void }).draw()
    expect(card('c1')).toContain(colors.error)
    expect(card('c1')).not.toContain(colors.warning)
    engine.dispose()
    raf.mockRestore()
  })

  it('clears the selection on a right-click on the background, and keeps it on a selected item', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1400, bottom: 800, width: 1400, height: 800, x: 0, y: 0, toJSON() {} })
    const rightClick = (x: number, y: number) => root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, button: 2, clientX: x, clientY: y }))
    const scene = buildControlFlowScene([makeTask('t1', 'Alpha')], [], { nodes: { 'Package\\Alpha': { x: 100, y: 100, width: 228, height: 64 } }, annotations: [] })
    const onSelectNodes = vi.fn(), onSelectConstraint = vi.fn(), onSelectComponents = vi.fn(), onSelectPath = vi.fn()
    const common = {
      root, scene, colors, selectedConstraints: new Set<string>(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select' as const, onSelectNodes, onSelectConstraint,
      onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {}, onFailed() {}
    }
    const control = new SsisCanvasEngine({ ...common, selectedNodes: new Set(['t1']) })
    rightClick(140, 120)
    expect(onSelectNodes).not.toHaveBeenCalled()
    rightClick(900, 600)
    expect(onSelectNodes).toHaveBeenCalledExactlyOnceWith(new Set())
    expect(onSelectConstraint).toHaveBeenCalledExactlyOnceWith(null)
    control.dispose()

    const dfScene = buildDataFlowScene([makeDfComp('1', 'Src', 'Source', 'OleDbSource')], [], { nodes: { 'Package\\DFT\\Src': { x: 100, y: 100, width: 228, height: 90 } }, annotations: [] })
    const flow = new SsisCanvasEngine({
      ...common, selectedNodes: new Set(),
      dataFlow: { scene: dfScene, selectedComponents: new Set(['1']), selectedPaths: new Set(), onSelectComponents, onSelectPath } as unknown as NonNullable<ConstructorParameters<typeof SsisCanvasEngine>[0]['dataFlow']>
    })
    const placed = dfScene.componentById.get('1')!
    rightClick(placed.x + 60, placed.y + 12)
    expect(onSelectComponents).not.toHaveBeenCalled()
    rightClick(1200, 700)
    expect(onSelectComponents).toHaveBeenCalledExactlyOnceWith(new Set())
    expect(onSelectPath).toHaveBeenCalledExactlyOnceWith(null)
    flow.dispose()
    raf.mockRestore()
  })
})

describe('P1-26, P2-02, P2-04, P2-08: Interactive SchemaPropagationDrawer, ColumnLineagePanel, Toolbox & Minimap checks', () => {
  it('P1-26: SchemaPropagationDrawer blocks silent apply of hidden filtered-out selections and offers confirmation or visible-only apply', () => {
    const plan: SsisSchemaPropagationPlanDto = {
      refreshedComponentId: 'src',
      refreshedComponentName: 'Source',
      changes: [
        {
          changeId: 'safe-1', hopOrder: 1, componentId: 'c1', componentName: 'Sort', componentKind: 'Sort', componentRole: 'Transform',
          changeKind: 'syncInputColumn', severity: 'safe', defaultSelected: true, canApply: true,
          lineageId: '1', columnName: 'Name', targetCollection: 'inputColumn', summary: 'Sync Name'
        },
        {
          changeId: 'warn-1', hopOrder: 2, componentId: 'c2', componentName: 'Dest', componentKind: 'OleDbDestination', componentRole: 'Destination',
          changeKind: 'typeNarrowing', severity: 'warning', defaultSelected: false, canApply: true,
          lineageId: '1', columnName: 'Name', targetCollection: 'externalMetadataColumn', summary: 'Narrowing Name'
        }
      ],
      safeCount: 1, warningCount: 1, breakingCount: 0, totalCount: 2, hasCycles: false, cycleComponentIds: [], warnings: []
    }
    const onApply = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(SchemaPropagationDrawer, {
          plan, applying: false, error: '', onApply, onClose: () => {}, onFocusComponent: () => {}
        }))
      })
      // Switch to Warnings filter (safe-1 is still selected but now hidden!)
      const filters = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Filter Propagation Changes by Severity"] [role="radio"]')]
      expect(filters.map(button => button.textContent)).toEqual(['All 2', 'Safe 1', 'Warnings 1', 'Breaking 0'])
      const warnBtn = filters.find(button => button.textContent === 'Warnings 1')!
      act(() => { warnBtn.click() })
      expect(host.textContent).toContain('1 selected change is hidden by the active severity filter')

      // First click on Apply MUST NOT silently call onApply — it opens inline confirmation!
      const applyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Apply Selected'))!
      act(() => { applyBtn.click() })
      expect(onApply).not.toHaveBeenCalled()
      expect(host.textContent).toContain('Confirm Apply All (1)')

      // Confirming applies cleanly
      const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Confirm Apply All (1)'))!
      act(() => { confirmBtn.click() })
      expect(onApply).toHaveBeenCalledWith(['safe-1'])
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })

  it('P2-02: ColumnLineagePanel searches hop renames, differentiates zero-match search, switches tab on diagnostic click, and disables untraced columns', () => {
    const trace: SsisColumnTraceDto = {
      lineageId: '10', columnName: 'FullName', formattedType: 'wstr(100)',
      originComponentId: 'c1', originComponentName: 'Source',
      upstreamComponentIds: ['c1'], downstreamComponentIds: ['c2'],
      highlightedComponentIds: ['c1', 'c2'], highlightedPathIds: ['p1'], errorBranchPathIds: [],
      highlightedLineageIds: ['10'],
      hops: [
        { componentId: 'c1', componentName: 'Source', componentRole: 'Source', componentKind: 'OleDbSource', hopKind: 'origin', direction: 'selected', lineageId: '10', columnName: 'FullName', dataType: 'wstr(100)', isErrorBranch: false },
        { componentId: 'c2', componentName: 'AliasTransform', componentRole: 'Transform', componentKind: 'DerivedColumn', hopKind: 'rename', direction: 'downstream', lineageId: '10', columnName: 'CustomerAlias', previousColumnName: 'FullName', dataType: 'wstr(100)', isErrorBranch: false }
      ],
      diagnostics: []
    }
    const comp = makeDfComp('c1', 'Source', 'Source', 'OleDbSource', 1)
    const onSelectLineage = vi.fn()
    const onFocusComponent = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(ColumnLineagePanel, {
          components: [comp],
          tracesByLineageId: { '10': trace },
          diagnostics: [{ code: 'D1', severity: 'error', message: 'Broken', componentId: 'c1', lineageId: '10' }],
          activeLineageId: null,
          selectedComponentId: 'c1',
          onSelectLineage,
          onFocusComponent
        }))
      })

      // Untraced column button on selected component is disabled
      const untracedBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Untraced')) as HTMLButtonElement
      expect(untracedBtn.disabled).toBe(true)

      // Searching for downstream renamed hop ('CustomerAlias') finds the trace!
      const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      act(() => {
        nativeSet.call(input, 'CustomerAlias')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(host.textContent).toContain('FullName')

      // Searching for non-matching term shows zero-match copy (not "No columns in this Data Flow yet")
      act(() => {
        nativeSet.call(input, 'ZZZ_NO_MATCH')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(host.textContent).toContain('No columns match')
      expect(host.textContent).not.toContain('No columns in this Data Flow yet')

      // Switching to Diagnostics and clicking a diagnostic with lineageId switches back to Lineage tab!
      const diagTab = [...host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('Diagnostics'))!
      act(() => { diagTab.click() })
      const diagCard = host.querySelector<HTMLButtonElement>('.ssis-lineage-diag-card')!
      act(() => { diagCard.click() })
      expect(onSelectLineage).toHaveBeenCalledWith('10')
      expect(onFocusComponent).toHaveBeenCalledWith('c1')
      const lineageTab = [...host.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('Lineage'))!
      expect(lineageTab.getAttribute('aria-selected')).toBe('true')
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })

  it('says that the columns and diagnostics of a Data Flow are loading, or could not be loaded, rather than that it has none', () => {
    const panel = (unread: 'loading' | 'failed' | undefined) => {
      const host = document.createElement('div'), root = createRoot(host)
      act(() => root.render(createElement(ColumnLineagePanel, { unread, components: [], tracesByLineageId: {}, diagnostics: [], activeLineageId: null, selectedComponentId: null, onSelectLineage: vi.fn(), onFocusComponent: vi.fn() })))
      const columns = host.querySelector('.ssis-lineage-empty')!.textContent, count = [...host.querySelectorAll('.ssis-sub-tab-count')].map(item => [item.textContent, item.getAttribute('data-room'), item.getAttribute('aria-hidden')])
      act(() => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(tab => tab.textContent!.includes('Diagnostics'))!.click())
      const diagnostics = host.querySelector('.ssis-lineage-body')!.textContent
      act(() => root.unmount())
      return [columns, count, diagnostics]
    }
    expect(panel('loading')).toEqual(['Loading columns…', [['', 'empty', 'true']], 'Loading diagnostics…'])
    expect(panel('failed')).toEqual(['This Data Flow could not be loaded, so its columns are not known.', [['', 'empty', 'true']], 'This Data Flow could not be loaded, so its diagnostics are not known.'])
    expect(panel(undefined)).toEqual([expect.stringContaining('No columns in this Data Flow yet'), [['0', '', null]], expect.stringContaining('0')])
    // The count is out of sight then, in the room it will take, so the Diagnostics tab does not move when it comes.
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/\.ssis-sub-tab-count\[data-room\] \{[^}]*min-width: calc\(2ch/)
    expect(css).toMatch(/\.ssis-sub-tab-count\[data-room="empty"\] \{ visibility: hidden; \}/)
  })

  it('P2-04: Toolbox & DataFlowToolbox trim whitespace queries, dismiss popover on Escape/outside-click, and honor Shift+Double-Click', () => {
    const onInsertShared = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const sharedScripts = [{
      name: 'MyHelper',
      sourcePath: 'shared-scripts/MyHelper',
      kind: 'scriptTask' as const,
      tier: 'tierB' as const,
      manifestIsShared: true,
      packageCount: 1,
      projectCount: 1,
      usageSummary: '1 usage',
      usages: [],
      contract: {
        inputs: [],
        outputs: [],
        inputColumns: [],
        outputColumns: []
      }
    }]
    try {
      act(() => {
        root.render(createElement(Toolbox, {
          onInsert: () => {},
          onInsertSharedScript: onInsertShared,
          sharedScripts
        }))
      })
      // Whitespace-only query MUST NOT hide Solution Library or show empty state!
      const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      act(() => {
        nativeSet.call(search, '   ')
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(host.textContent).toContain('Solution Library')
      expect(host.textContent).not.toContain('No matching tasks')

      // Shift+Double-Click inserts as 'copy'
      const item = host.querySelector<HTMLElement>('[data-ssis-toolbox-shared-script]')!
      act(() => {
        item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, shiftKey: true }))
      })
      expect(onInsertShared).toHaveBeenCalledWith(sharedScripts[0], 'copy')

      // Open '...' popover and dismiss with Escape (and also outside click)
      const modeBtn = host.querySelector<HTMLButtonElement>('.ssis-toolbox-lib-mode-btn')!
      act(() => { modeBtn.click() })
      expect(host.querySelector('.ssis-toolbox-mode-popover')).not.toBeNull()
      act(() => {
        modeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(host.querySelector('.ssis-toolbox-mode-popover')).toBeNull()
      act(() => { modeBtn.click() })
      expect(host.querySelector('.ssis-toolbox-mode-popover')).not.toBeNull()
      act(() => {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      })
      expect(host.querySelector('.ssis-toolbox-mode-popover')).toBeNull()

      // DataFlowToolbox trims whitespace queries too
      act(() => {
        root.render(createElement(DataFlowToolbox, {
          onInsert: () => {},
          onInsertSharedScript: () => {}
        }))
      })
      const dfSearch = host.querySelector<HTMLInputElement>('input[type="search"]')!
      act(() => {
        nativeSet.call(dfSearch, '  ')
        dfSearch.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(host.textContent).toContain('Solution Library')
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })

  it('P2-08: Minimap freezes mapping during drag, strokes corridor samples, has explicit useEffect deps, and handles lostpointercapture', () => {
    const minimapSrc = readFileSync('src/renderer/src/ssis-studio/canvas/Minimap.tsx', 'utf8')
    expect(minimapSrc).toContain('dragMappingRef')
    expect(minimapSrc).toContain('onLostPointerCapture')
    expect(minimapSrc).toContain('edge.routedViaSamples')
    expect(minimapSrc).toContain('[scene, dataFlowScene, activeLineage, camera, viewportWidth, viewportHeight, selectedNodes, colors, drawNow]')

    const onNavigate = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(Minimap, {
          scene: buildControlFlowScene([], [], { nodes: {}, annotations: [] }),
          camera: { x: 0, y: 0, scale: 1 },
          viewportWidth: 960,
          viewportHeight: 600,
          selectedNodes: new Set<string>(),
          colors,
          onNavigate
        }))
      })
      const canvas = host.querySelector('canvas')!
      canvas.setPointerCapture = () => {}
      canvas.releasePointerCapture = () => {}
      canvas.hasPointerCapture = () => false
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 172, bottom: 104, width: 172, height: 104, x: 0, y: 0, toJSON() {} })
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0, clientX: 86, clientY: 52, bubbles: true }))
        canvas.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1, bubbles: true }))
        canvas.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 140, clientY: 80, bubbles: true }))
      })
      // Lost pointer capture ended drag so subsequent pointermove does NOT fire onNavigate
      expect(onNavigate).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })
})

describe('P0-02, P0-13, P0-14, P0-15, P1-03, P1-05, P1-07, P1-10, P1-19, P1-23, P1-30, P2-12, P2-16: Designer wiring invariants', () => {
  it('enforces PackageDesignerTab & DataFlowView lifecycle, selector, controller, sidecar, and notice invariants', () => {
    const pkgSrc = readFileSync('src/renderer/src/ssis-studio/canvas/PackageDesignerTab.tsx', 'utf8')
    const dfSrc = readFileSync('src/renderer/src/ssis-studio/canvas/DataFlowView.tsx', 'utf8')

    // P0-02: DataFlowView stays mounted across sub-tab switches & hoists per-task sessions + unsaved new tasks
    expect(pkgSrc).toContain('dataFlowEverOpened')
    expect(pkgSrc).toContain('onEnsurePackageSaved: saveLogicalPackage')
    expect(dfSrc).toContain('taskSessionsRef')
    expect(dfSrc).toContain('unsavedNewTask')

    // P0-13: PackageDesignerTab detaches and scrubs closed Data Viewers
    expect(pkgSrc.match(/detachActiveDataViewers/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    expect(pkgSrc.match(/scrubDataViewers/g)?.length ?? 0).toBeGreaterThanOrEqual(2)

    // P0-14: DataFlowView tracks lastHandledFocusSeqRef
    expect(dfSrc).toContain('lastHandledFocusSeqRef')

    // P0-15: Permanent hostRef mount + authoritative sidecar sync
    expect(dfSrc).toContain('onSidecarLayoutUpdated')
    expect(pkgSrc).toContain('handleDataFlowSidecarLayoutUpdated')
    expect(dfSrc).not.toContain('loading ? <div className="ssis-designer-state"')

    // P1-03: Close SsisEditorModal on Open in SQL Workbench handoff
    expect(pkgSrc).toContain('setEditorTarget(null)')

    // P1-05: Guard Control Flow controller registration & focus/pointer capture while subTab === 'dataFlow'
    expect(pkgSrc).toContain("if (subTab === 'dataFlow') return")
    expect(pkgSrc).toContain("if (subTab !== 'dataFlow') activateSsisCanvasController(packageId)")
    expect(dfSrc).toContain('if (!active) return')

    // P1-07: Data Flow refresh/propagation/blueprint notices dispatch via NotificationService toasts (zero layout shift) with stale-action cleanup
    expect(dfSrc).toContain('ssis:df-refresh:')
    expect(dfSrc).toContain('notifications?.dropActions(')
    expect(dfSrc).not.toContain('ssis-df-refresh-notice')

    // P1-10: Fixed folder:${projectId}:connections node key (zero stale project:${projectId}:connections)
    expect(pkgSrc).toContain('folder:${projectId}:connections')
    expect(pkgSrc).not.toContain('project:${projectId}:connections')

    // P1-12: Event Handler viewport fallback & Event Handler Data Flow task collection
    expect(pkgSrc).toContain('activeScope.handlerId ? cur.layout.eventHandlers[activeScope.handlerId]')
    expect(pkgSrc).toContain('collectDataFlowTasks(model.executables, model.eventHandlers)')

    // P1-19: Memoized SsisPerfImportModal callbacks
    expect(pkgSrc).toContain('onListCatalog={handleListPerfCatalog}')

    // P1-23: Dedicated startingRun + launchAbortedRef
    expect(pkgSrc).toContain('startingRun')
    expect(pkgSrc).toContain('launchAbortedRef')

    // P1-30: Narrow useServiceSelector slices instead of coarse useServiceSnapshot(ssisStudio)
    expect(pkgSrc).not.toContain('useServiceSnapshot(ssisStudio)')
    expect(dfSrc).not.toContain('useServiceSnapshot(ssisStudio)')

    // P1-48: DataFlowView uses ownerProject.trusted
    expect(dfSrc).toContain('ownerProject ? ownerProject.trusted : workspaceTrustedGlobal')

    // P2-16: Watch selectedTargetId:resolvedTargetId for Auto-mode portability re-analysis
    expect(pkgSrc).toContain('${selectedTargetId}:${resolvedTargetId')

    // Round 1 fix #2: DataFlowView task-switch flush merges pendingBeforeSwitch with readAuthoritativeSidecar()
    expect(dfSrc).toContain('const flushPendingSidecar = (): Promise<void> =>')
    expect(dfSrc).not.toContain('layout: pendingBeforeSwitch')

    // Round 1 fix #3: packageReloadSeq clears taskSessionsRef & calls syncDirtyRegistrations() even when !resolvedTaskId
    const reloadIdx = dfSrc.indexOf('if (packageReloadSeq === lastReloadSeqRef.current) return')
    expect(reloadIdx).toBeGreaterThan(-1)
    const reloadBlock = dfSrc.slice(reloadIdx, reloadIdx + 900)
    expect(reloadBlock).toContain('taskSessionsRef.current.clear()')
    expect(reloadBlock).toContain('syncDirtyRegistrations()')
    expect(reloadBlock.indexOf('syncDirtyRegistrations()')).toBeLessThan(reloadBlock.indexOf('if (!resolvedTaskId) return'))
  })

  it('Round 1 fixes: engine draggedIds sync/Ctrl-deselect, nested container drag-out shrink, and sparse UnionAll input numbering', async () => {
    // 1. Nested ancestor shrink (Outer -> Inner -> Child dragged out to package root)
    const child = makeTask('child', 'LeafTask', 'ExecuteSql', 'Package\\OuterSeq\\InnerSeq')
    const inner = makeContainer('inner', 'InnerSeq', [child], [], 'Package\\OuterSeq')
    const outer = makeContainer('outer', 'OuterSeq', [inner])
    const nestedLayout: SsisCanvasLayoutDto = {
      nodes: {
        'Package\\OuterSeq': { x: 40, y: 40, width: 700, height: 420 },
        'Package\\OuterSeq\\InnerSeq': { x: 24, y: 24, width: 520, height: 280 },
        'Package\\OuterSeq\\InnerSeq\\LeafTask': { x: 24, y: 24, width: 228, height: 64 }
      },
      annotations: []
    }
    const nestedScene = buildControlFlowScene([outer], [], nestedLayout)
    const nestedTarget = resolveDropTargetContainer(nestedScene, new Set(['child']), 900, 0, 'child')
    expect(nestedTarget?.reparent).toBe(true)
    expect(nestedTarget?.targetContainerId).toBeNull()
    const reparented = reparentExecutables(
      { executables: [outer], precedenceConstraints: [], layout: nestedLayout },
      new Set(['child']),
      null,
      900,
      0
    )
    expect(reparented.state.layout.nodes['Package\\OuterSeq\\InnerSeq']?.width).toBe(CONTAINER_MIN_WIDTH)
    expect(reparented.state.layout.nodes['Package\\OuterSeq\\InnerSeq']?.height).toBe(CONTAINER_MIN_HEIGHT)
    expect(reparented.state.layout.nodes['Package\\OuterSeq']?.width).toBe(CONTAINER_MIN_WIDTH)
    expect(reparented.state.layout.nodes['Package\\OuterSeq']?.height).toBe(CONTAINER_MIN_HEIGHT)

    // 2. UnionAll auto-expand skips existing sparse input numbers (e.g. [Input 1, Input 3] -> Input 4, never duplicate Input 3)
    const s1 = makeDfComp('s1', 'Src1', 'Source', 'OleDbSource', 1)
    const s2 = makeDfComp('s2', 'Src2', 'Source', 'OleDbSource', 1)
    const s3 = makeDfComp('s3', 'Src3', 'Source', 'OleDbSource', 1)
    const sparseUa: SsisDataFlowComponentDto = {
      id: 'ua',
      refId: 'Package\\DFT\\UA',
      name: 'UA',
      componentClassId: 'Microsoft.UnionAll',
      kind: 'UnionAll',
      role: 'Transform',
      displayLabel: 'Union All',
      inputs: [
        { id: 'Package\\DFT\\UA.Inputs[Union All Input 1]', refId: 'Package\\DFT\\UA.Inputs[Union All Input 1]', name: 'Union All Input 1', isErrorOut: false, columnCount: 0 },
        { id: 'Package\\DFT\\UA.Inputs[Union All Input 3]', refId: 'Package\\DFT\\UA.Inputs[Union All Input 3]', name: 'Union All Input 3', isErrorOut: false, columnCount: 0 }
      ],
      outputs: [{ id: 'Package\\DFT\\UA.Outputs[Out]', refId: 'Package\\DFT\\UA.Outputs[Out]', name: 'Out', isErrorOut: false, columnCount: 0 }],
      columns: [],
      properties: []
    }
    const uaState: DataFlowModelState = {
      components: [s1, s2, s3, sparseUa],
      paths: [
        { id: 'p1', refId: 'p1', name: 'p1', startId: 's1-out', endId: 'Package\\DFT\\UA.Inputs[Union All Input 1]', sourceComponentId: 's1', sourceOutputId: 's1-out', sourceOutputName: 'Out', targetComponentId: 'ua', targetInputId: 'Package\\DFT\\UA.Inputs[Union All Input 1]', targetInputName: 'Union All Input 1', isErrorOutput: false, carriedLineageIds: [] },
        { id: 'p2', refId: 'p2', name: 'p2', startId: 's2-out', endId: 'Package\\DFT\\UA.Inputs[Union All Input 3]', sourceComponentId: 's2', sourceOutputId: 's2-out', sourceOutputName: 'Out', targetComponentId: 'ua', targetInputId: 'Package\\DFT\\UA.Inputs[Union All Input 3]', targetInputName: 'Union All Input 3', isErrorOutput: false, carriedLineageIds: [] }
      ],
      layout: { nodes: {}, annotations: [] },
      tracesByLineageId: {},
      diagnostics: []
    }
    const addedUa = addDataFlowPath(uaState, 's3', false, 'ua', 'Package\\DFT')
    expect(addedUa.created?.targetInputName).toBe('Union All Input 4')
    const updatedUa = addedUa.state.components.find(c => c.id === 'ua')!
    expect(new Set(updatedUa.inputs.map(i => i.id)).size).toBe(updatedUa.inputs.length)

    // 3. SsisCanvasEngine: clicking unselected node B while A is still in options.selectedNodes drags/reparents B (not stale A),
    //    and Ctrl-clicking already-selected node A deselects A without arming a phantom drag!
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1400 })
    Object.defineProperty(root, 'clientHeight', { value: 800 })
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1400, bottom: 800, width: 1400, height: 800, x: 0, y: 0, toJSON() {} })
    root.setPointerCapture = () => {}
    root.releasePointerCapture = () => {}
    root.hasPointerCapture = () => false

    const nodeA = makeTask('a', 'NodeA')
    const nodeB = makeTask('b', 'NodeB')
    const seq = makeContainer('seq', 'TargetSeq', [makeTask('inside', 'Inside')])
    const scene = buildControlFlowScene([nodeA, nodeB, seq], [], {
      nodes: {
        'Package\\NodeA': { x: 40, y: 40, width: 228, height: 64 },
        'Package\\NodeB': { x: 340, y: 40, width: 228, height: 64 },
        'Package\\TargetSeq': { x: 320, y: 220, width: 320, height: 180 },
        'Package\\TargetSeq\\Inside': { x: 24, y: 16, width: 228, height: 64 }
      },
      annotations: []
    })
    const onCommitDrag = vi.fn()
    const onSelectNodes = vi.fn()
    const engine = new SsisCanvasEngine({
      root,
      scene,
      colors,
      selectedNodes: new Set(['a']), // Intentionally NOT updated synchronously when onSelectNodes fires!
      selectedConstraints: new Set(),
      camera: { x: 0, y: 0, scale: 1 },
      interactionMode: 'select',
      onSelectNodes,
      onSelectConstraint() {},
      onToggleContainerCollapse() {},
      onPreviewDrag() {},
      onCommitDrag,
      onConnect() {},
      onDoubleClickNode() {},
      onDoubleClickConstraint() {},
      onCameraChanged() {},
      onFailed() {}
    })
    await Promise.resolve()

    // Drag unselected NodeB (x=340..568, y=40..104) straight down into TargetSeq (x=320..640, y=220..400)
    // WITHOUT calling engine.update(...) in between pointerdown and pointermove!
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 10, button: 0, clientX: 400, clientY: 60 }))
    root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 10, buttons: 1, clientX: 400, clientY: 300 }))
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 10, button: 0, clientX: 400, clientY: 300 }))
    expect(onCommitDrag).toHaveBeenCalledTimes(1)
    expect(onCommitDrag.mock.calls[0]![2]?.targetContainerId).toBe('seq')

    // Ctrl-click already-selected NodeA (x=40..268, y=40..104) -> deselects A and does NOT arm drag!
    onCommitDrag.mockClear()
    root.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 11, button: 0, ctrlKey: true, clientX: 100, clientY: 60 }))
    root.dispatchEvent(new PointerEvent('pointermove', { pointerId: 11, buttons: 1, ctrlKey: true, clientX: 250, clientY: 200 }))
    root.dispatchEvent(new PointerEvent('pointerup', { pointerId: 11, button: 0, ctrlKey: true, clientX: 250, clientY: 200 }))
    expect(onCommitDrag).not.toHaveBeenCalled()

    engine.dispose()
    raf.mockRestore()
  })
})
