// Dropping cards on the SSIS canvases: the dropped card gives way, what was already arranged stays where it was drawn.
import { describe, expect, it } from 'vitest'
import type { Rect } from '../src/renderer/src/plans/geometry'
import { classifyExecutableKind, type SsisCanvasLayoutDto, type SsisExecutableDto, type SsisNodeGeometryDto } from '../src/shared/ssis-studio/graph'
import {
  addExecutableFromToolbox, addExtensionTaskFromToolbox, addLibraryScriptTaskToScope, buildControlFlowScene, mergeBlueprintIntoControlFlowScope, moveNodesLayoutOnly,
  reparentExecutables, settleDroppedNodes, type GraphScopeState
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  addDataFlowComponentFromToolbox, addDataFlowExtensionFromToolbox, addLibraryScriptComponentToDataFlow, applyPropagationSnapshotToModel, buildDataFlowScene, moveComponentsLayoutOnly,
  settleDroppedComponents, type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { nearestFreeOffset } from '../src/renderer/src/ssis-studio/canvas/free-spot'

const spacing = { minX: 20, minY: 20, gapX: 26, gapY: 26 }
const card = (x: number, y: number): Rect => ({ x, y, width: 228, height: 64 })
const saved = (x: number, y: number, more: Partial<SsisNodeGeometryDto> = {}): SsisNodeGeometryDto => ({ ...card(x, y), ...more })
const meets = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

function exec(name: string, children?: readonly SsisExecutableDto[], parent = 'Package'): SsisExecutableDto {
  const creationName = children ? 'STOCK:SEQUENCE' : 'Microsoft.ExecuteSQLTask'
  return {
    id: name, refId: `${parent}\\${name}`, dtsId: name, objectName: name, creationName, kind: classifyExecutableKind(creationName, creationName), isContainer: !!children, disabled: false,
    delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: children ?? [], precedenceConstraints: [], eventHandlers: []
  }
}
const scope = (executables: readonly SsisExecutableDto[], nodes: SsisCanvasLayoutDto['nodes']): GraphScopeState => ({ executables, precedenceConstraints: [], layout: { nodes, annotations: [] } })
const drawn = (state: GraphScopeState) => buildControlFlowScene(state.executables, state.precedenceConstraints, state.layout)
const places = (state: GraphScopeState, except: readonly string[] = []) => Object.fromEntries(drawn(state).nodes.filter(node => !except.includes(node.id)).map(({ id, x, y }) => [id, [x, y]]))

describe('the nearest free spot', () => {
  it('leaves a card that is clear of the others, and moves one that is not the shortest way', () => {
    expect(nearestFreeOffset([card(0, 100)], [card(0, 0)], spacing)).toEqual({ x: 0, y: 0 })
    expect(nearestFreeOffset([card(0, 40)], [card(0, 0)], spacing)).toEqual({ x: 0, y: 50 })
    expect(nearestFreeOffset([card(0, -40)], [card(0, 0)], spacing)).toEqual({ x: 0, y: -50 })
    expect(nearestFreeOffset([card(210, 0)], [card(0, 0)], spacing)).toEqual({ x: 44, y: 0 })
    expect(nearestFreeOffset([card(0, 0)], [card(0, 0)], spacing)).toEqual({ x: 0, y: 90 })
  })

  it('keeps several cards in formation, and inside the container they were dropped in', () => {
    const column = [0, 90, 180, 270].map(y => card(0, y))
    const offset = nearestFreeOffset([card(20, 100), card(20, 190)], column, spacing)
    expect(offset).toEqual({ x: 234, y: 0 })
    expect(nearestFreeOffset([card(0, 10)], [card(0, 0)], spacing, { x: 0, y: 0 })).toEqual({ x: 0, y: 80 })
    expect(nearestFreeOffset([card(-10, -20)], [card(0, 0)], spacing, { x: -10, y: -20 })).toEqual({ x: 0, y: 110 })
  })

  it('stays quick on a large canvas', () => {
    const grid = Array.from({ length: 900 }, (_, index) => card((index % 30) * 254, Math.floor(index / 30) * 90))
    const dropped = [card(3_810, 1_350), card(3_810, 1_440), card(3_810, 1_530)]
    const { x, y } = nearestFreeOffset(dropped, grid, spacing)
    for (const rect of dropped) expect(grid.some(other => meets({ ...rect, x: rect.x + x, y: rect.y + y }, other))).toBe(false)
  })
})

describe('dropping on the Control Flow canvas', () => {
  const pair = scope([exec('Prepare'), exec('Load')], { 'Package\\Prepare': saved(200, 100), 'Package\\Load': saved(200, 220) })

  it.each([
    ['a Toolbox task', (at: { x: number; y: number }) => addExecutableFromToolbox(pair, 'ScriptTask', at, null).state],
    ['an installed task', (at: { x: number; y: number }) => addExtensionTaskFromToolbox(pair, { name: 'Custom', creationName: 'Contoso.Task' } as Parameters<typeof addExtensionTaskFromToolbox>[1], at, null).state],
    ['a shared script', (at: { x: number; y: number }) => addLibraryScriptTaskToScope(pair, { dtsId: 'new', displayName: 'Shared' }, at, null).state],
    ['a blueprint', (at: { x: number; y: number }) => mergeBlueprintIntoControlFlowScope(pair, [exec('One'), exec('Two')], [], { 'Package\\One': saved(at.x, at.y), 'Package\\Two': saved(at.x, at.y + 90) }, null)]
  ])('gives %s the nearest free spot and leaves the arranged tasks alone', (_name, drop) => {
    const next = drop({ x: 160, y: 205 }), scene = drawn(next)
    const added = scene.nodes.filter(node => node.id !== 'Prepare' && node.id !== 'Load')
    expect(places(next, added.map(node => node.id))).toEqual({ Prepare: [200, 100], Load: [200, 220] })
    for (const node of added) for (const other of scene.nodes) if (node !== other) expect(meets(node, other)).toBe(false)
    // What is saved is what is drawn, so it opens the same way.
    for (const node of added) expect(next.layout.nodes[node.refId]).toMatchObject({ x: node.x, y: node.y })
    if (added.length === 2) expect(added[1]!.y - added[0]!.y).toBe(90)
  })

  it('leaves a task dropped on free canvas where it was let go', () => {
    const { state, created } = addExecutableFromToolbox(pair, 'ScriptTask', { x: 600, y: 111 }, null)
    expect(drawn(state).nodeById.get(created.id)).toMatchObject({ x: 600, y: 111 })
    expect(Object.keys(state.layout.nodes)).toHaveLength(3)
  })

  it('keeps an automatic layout in place', () => {
    const auto = scope([exec('Prepare'), exec('Load')], {})
    const { state, created } = addExecutableFromToolbox(auto, 'ScriptTask', { x: 80, y: 300 }, null)
    expect(places(state, [created.id])).toEqual(places(auto))
  })

  it('makes a dragged task give way as well, also into a container', () => {
    const ids = new Set(['Prepare'])
    const dropped = settleDroppedNodes(pair, { ...pair, layout: moveNodesLayoutOnly(pair.executables, [], pair.layout, ids, 10, 100) }, ids)
    expect(places(dropped)).toMatchObject({ Load: [200, 220] })
    expect(places(dropped)['Prepare']).toEqual([210, 130])

    const nested = scope([exec('Task'), exec('Box', [exec('Inside', undefined, 'Package\\Box')])], {
      'Package\\Task': saved(700, 100), 'Package\\Box': { x: 100, y: 100, width: 300, height: 300 }, 'Package\\Box\\Inside': saved(130, 160)
    })
    const moved = settleDroppedNodes(nested, reparentExecutables(nested, new Set(['Task']), 'Box', -560, 70).state, new Set(['Task']))
    const scene = drawn(moved)
    expect(scene.nodeById.get('Inside')).toMatchObject({ x: 130, y: 160 })
    expect(scene.nodeById.get('Task')).toMatchObject({ parentId: 'Box', y: 250 })
    expect(scene.nodeById.get('Box')).toMatchObject({ x: 100, y: 100 })
  })

  it('lands under the pointer in a container that is drawn away from its saved position', () => {
    const compact = scope([exec('First'), exec('Box', [exec('Inside', undefined, 'Package\\Box')])], {
      'Package\\First': saved(100, 80), 'Package\\Box': { x: 100, y: 140, width: 600, height: 300 }, 'Package\\Box\\Inside': saved(130, 200)
    })
    const box = drawn(compact).nodeById.get('Box')!
    expect(box.y).toBeGreaterThan(140)
    const at = { x: box.x + 300, y: box.y + 160 }
    const { state, created } = addExecutableFromToolbox(compact, 'ScriptTask', at, 'Box')
    expect(drawn(state).nodeById.get(created.id)).toMatchObject(at)
    expect(places(state, [created.id])).toEqual(places(compact))
  })

  it('never moves a sibling, whatever the arrangement', () => {
    let seed = 7
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit }
    for (let round = 0; round < 60; round++) {
      const tasks = Array.from({ length: 8 }, (_, index) => exec(`T${index}`))
      const before = scope(tasks, Object.fromEntries(tasks.map(task => [task.refId, { x: random(700), y: random(500), width: 150, height: 42 }])))
      const { state, created } = addExecutableFromToolbox(before, round % 3 ? 'ScriptTask' : 'Sequence', { x: random(700), y: random(500) }, null)
      expect(places(state, [created.id]), `round ${round}`).toEqual(places(before))
    }
  })
})

describe('dropping on the Data Flow canvas', () => {
  const task = 'Package\\DFT'
  const empty = { components: [], paths: [], layout: { nodes: {}, annotations: [] }, tracesByLineageId: {}, diagnostics: [] } satisfies DataFlowModelState
  const source = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 80 }, task).state
  const flow = addDataFlowComponentFromToolbox(source, 'OleDbDestination', { x: 460, y: 80 }, task).state
  const scene = (state: DataFlowModelState) => buildDataFlowScene(state.components, state.paths, state.layout)
  const at = (state: DataFlowModelState, count = 2) => scene(state).components.slice(0, count).map(({ x, y }) => [x, y])

  it.each([
    ['a Toolbox component', () => addDataFlowComponentFromToolbox(flow, 'Sort', { x: 420, y: 60 }, task).state],
    ['an installed component', () => addDataFlowExtensionFromToolbox(flow, { name: 'Custom', creationName: 'Contoso.Sort', role: 'transform' } as Parameters<typeof addDataFlowExtensionFromToolbox>[1], { x: 420, y: 60 }, task).state],
    ['a shared script', () => addLibraryScriptComponentToDataFlow(flow, { displayName: 'Shared', vstaProjectName: 'SC_1' }, { x: 420, y: 60 }, task).state],
    ['a blueprint', () => {
      const { components } = addDataFlowComponentFromToolbox(flow, 'Sort', { x: 0, y: 900 }, task).state
      return applyPropagationSnapshotToModel(flow, { ...empty, components }, { [components[2]!.refId]: { x: 420, y: 60, width: 246, height: 56 } })
    }]
  ])('gives %s a free spot and leaves the others alone', (_name, drop) => {
    const next = drop(), [first, second, added] = scene(next).components
    expect(at(next)).toEqual([[40, 80], [460, 80]])
    expect(meets(added!, first!) || meets(added!, second!)).toBe(false)
    expect(next.layout.nodes[added!.refId]).toMatchObject({ x: added!.x, y: added!.y })
  })

  it('makes a dragged component give way, and keeps an automatic layout in place', () => {
    const ids = new Set([flow.components[0]!.id])
    const dragged = settleDroppedComponents(flow, { ...flow, layout: moveComponentsLayoutOnly(flow.components, flow.paths, flow.layout, ids, 400, 20) }, ids)
    expect(at(dragged)[1]).toEqual([460, 80])
    const auto = { ...flow, layout: empty.layout }
    expect(at(addDataFlowComponentFromToolbox(auto, 'Sort', { x: 64, y: 400 }, task).state)).toEqual(at(auto))
  })
})
