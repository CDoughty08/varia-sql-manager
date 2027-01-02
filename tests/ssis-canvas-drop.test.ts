// Dropping cards on the SSIS canvases: the dropped card gives way, what was already arranged stays where it was drawn.
import { describe, expect, it, vi } from 'vitest'
import type { Rect } from '../src/renderer/src/plans/geometry'
import { classifyExecutableKind, type SsisCanvasLayoutDto, type SsisExecutableDto, type SsisNodeGeometryDto } from '../src/shared/ssis-studio/graph'
import {
  addExecutableFromToolbox, addExtensionTaskFromToolbox, addLibraryScriptTaskToScope, addPrecedenceConstraint, buildControlFlowScene, deleteGraphSelection, mergeBlueprintIntoControlFlowScope, moveNodesLayoutOnly, nudgeNodesLayoutOnly,
  reparentExecutables, settleDroppedNodes, toggleContainerCollapsedLayoutOnly, type GraphScopeState
} from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import {
  DataFlowHistory, addDataFlowComponentFromToolbox, addDataFlowExtensionFromToolbox, addDataFlowPath, addLibraryScriptComponentToDataFlow,
  applyPropagationSnapshotToModel, buildDataFlowScene, moveComponentsLayoutOnly, renameDataFlowComponent, settleDroppedComponents,
  collectUpstreamColumns, deleteDataFlowSelection, followLineageId, replaceDataFlowComponent, settleGrownComponents, toComponentEdits, type DataFlowModelState
} from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import type { SsisDataFlowColumnDto, SsisDataFlowComponentDto } from '../src/shared/ssis-studio/dataflow'
import { applyDerivedColumnConfig, parseDerivedColumnConfig } from '../src/shared/ssis-studio/editor-codecs'
import { makeRoomFor, nearestFreeOffset } from '../src/renderer/src/ssis-studio/canvas/free-spot'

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

  it('looks at each card of a large canvas only a few times, also for a large drop', () => {
    let reads = 0
    const counted = (x: number, y: number): Rect => ({ ...card(x, y), get x() { reads++; return x } })
    const grid = Array.from({ length: 900 }, (_, index) => counted((index % 30) * 254, Math.floor(index / 30) * 90))
    for (const count of [3, 300]) {
      const dropped = Array.from({ length: count }, (_, index) => counted(3_810 + Math.floor(index / 20) * 254, 1_350 + (index % 20) * 90))
      reads = 0
      const { x, y } = nearestFreeOffset(dropped, grid, spacing)
      expect(reads, `${count} cards`).toBeLessThan(20 * (grid.length + count))
      for (const rect of dropped) expect(grid.some(other => meets({ ...rect, x: rect.x + x, y: rect.y + y }, other))).toBe(false)
    }
  })

  it('weighs only the spots nearby where one of them is free', () => {
    const scattered = Array.from({ length: 900 }, (_, index) => card((index * 7_919) % 20_011, (index * 6_101) % 20_021))
    const abs = vi.spyOn(Math, 'abs')
    try {
      const { x, y } = nearestFreeOffset([scattered[450]!], scattered, spacing)
      expect(Math.hypot(x, y)).toBeLessThan(300)
      // Putting the spots in order compares their distances.
      expect(abs.mock.calls.length).toBeLessThan(scattered.length)
    } finally { abs.mockRestore() }
  })
})

describe('making room for a container that grew', () => {
  const spots = (grown: readonly string[], cards: Record<string, Rect>) => Object.fromEntries(makeRoomFor(new Set(grown), new Map(Object.entries(cards)), spacing))
  const box = { x: 0, y: 0, width: 280, height: 200 }

  it('moves only the cards it meets, round the others where that is near', () => {
    expect(spots(['Box'], { Box: box, Clear: card(0, 226), Right: card(306, 0) })).toEqual({})
    expect(spots(['Box'], { Box: box, Met: card(0, 150), Near: card(-212, 240) })).toEqual({ Met: { x: 42, y: 76 } })
  })

  it('pushes a column along in its order', () => {
    expect(spots(['Box'], { Box: box, First: card(0, 150), Second: card(0, 240), Third: card(0, 330), Last: card(0, 600) })).toEqual({ First: { x: 0, y: 76 }, Second: { x: 0, y: 76 }, Third: { x: 0, y: 76 } })
  })

  it('looks at each pair of cards only a few times in a very long column', () => {
    let reads = 0
    const count = 1_500, cards = new Map<string, Rect>([['Box', box]])
    for (let index = 0; index < count; index++) cards.set(`T${index}`, { ...card(0, 0), get y() { reads++; return 150 + index * 90 } })
    expect(makeRoomFor(new Set(['Box']), cards, spacing).size).toBe(count)
    expect(reads).toBeLessThan(20 * count * count)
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

  it('grows a container without throwing the tasks around it about', () => {
    const inBox = (more: Record<string, SsisNodeGeometryDto>, names: readonly string[]) =>
      scope([exec('Box', []), ...names.map(name => exec(name))], { 'Package\\Box': { x: 254, y: -36, width: 282, height: 130 }, ...more })
    const drop = (state: GraphScopeState) => addExecutableFromToolbox(state, 'ForLoop', { x: 278, y: 10 }, 'Box')
    // Expression is right below the container, Sql only near it.
    const loose = inBox({ 'Package\\Expression': saved(254, 120), 'Package\\Sql': saved(42, 210) }, ['Expression', 'Sql'])
    const { state, created } = drop(loose), scene = drawn(state)
    expect(places(state, [created.id, 'Expression'])).toEqual(places(loose, ['Expression']))
    const box = scene.nodeById.get('Box')!, moved = scene.nodeById.get('Expression')!
    expect(box.height).toBeGreaterThan(190)
    expect(moved).toMatchObject({ y: box.y + box.height + 26 })
    expect(Math.abs(moved.x - 254)).toBeLessThan(60)
    expect(meets(moved, scene.nodeById.get('Sql')!)).toBe(false)

    // A column under it moves down together and keeps its order.
    const column = inBox({ 'Package\\One': saved(254, 120), 'Package\\Two': saved(254, 210) }, ['One', 'Two'])
    const pushed = drawn(drop(column).state), one = pushed.nodeById.get('One')!, two = pushed.nodeById.get('Two')!
    expect([one.x, two.x, two.y - one.y]).toEqual([254, 254, 90])
  })

  it('makes room at every level, and leaves what a grown container does not meet, whatever the arrangement', () => {
    let seed = 11
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit }
    for (let round = 0; round < 60; round++) {
      const compact = () => round % 2 ? { width: 150, height: 42 } : { width: 228, height: 64 }
      const at = (x: number, y: number) => ({ x, y, ...compact() })
      const before = scope([exec('Out', [exec('In', [exec('Leaf', undefined, 'Package\\Out\\In')], 'Package\\Out'), exec('Side', undefined, 'Package\\Out')]), ...Array.from({ length: 6 }, (_, index) => exec(`T${index}`))], {
        'Package\\Out': { x: 300, y: 200, width: 500, height: 330 }, 'Package\\Out\\In': { x: 330, y: 250, width: 300, height: 140 }, 'Package\\Out\\In\\Leaf': at(360, 300), 'Package\\Out\\Side': at(330, 420),
        ...Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`Package\\T${index}`, at(random(1_000), random(900))]))
      })
      const was = drawn(before), inner = was.nodeById.get('In')!
      const { state, created } = addExecutableFromToolbox(before, round % 3 ? 'ScriptTask' : 'Sequence', { x: inner.x + random(250), y: inner.y + 40 + random(90) }, 'In')
      const scene = drawn(state), label = `round ${round}`
      const tops = scene.nodes.filter(node => node.parentId === null)
      for (const a of tops) for (const b of tops) if (a !== b) expect(meets(a, b), label).toBe(false)
      expect(scene.nodeById.get(created.id)!.parentId).toBe('In')
      // Nothing on this canvas is far from the containers, so no card has to go far either.
      for (const node of was.nodes) {
        const next = scene.nodeById.get(node.id)!
        if (node.id === 'Leaf' || node.id === 'In' || node.id === 'Out') expect(Math.max(node.x - next.x, node.y - next.y, next.x - node.x, next.y - node.y), label).toBeLessThan(250)
        // Only a card that the container, or one pushed along by it, came too close to has moved.
        const near = (other: Rect) => meets({ x: node.x - 20, y: node.y - 20, width: node.width + 40, height: node.height + 40 }, other)
        if (node.parentId === null && node.id !== 'Out' && (next.x !== node.x || next.y !== node.y)) expect(tops.some(other => other.id !== node.id && near(other)), `${label} ${node.id}`).toBe(true)
      }
    }
  })

  it('draws a very large package only a few times to make room', () => {
    const tasks = Array.from({ length: 1_500 }, (_, index) => exec(`T${index}`))
    // Drawing goes through the constraints of the package twice, to count and to route them.
    let passes = 0
    const precedenceConstraints: GraphScopeState['precedenceConstraints'] = Object.assign([], { *[Symbol.iterator]() { passes++ } })
    const before = { ...scope([exec('Box', [exec('Inside', undefined, 'Package\\Box')]), ...tasks], {
      'Package\\Box': { x: 0, y: 0, width: 280, height: 150 }, 'Package\\Box\\Inside': saved(26, 52), ...Object.fromEntries(tasks.map((task, index) => [task.refId, saved(0, 180 + index * 90)]))
    }), precedenceConstraints }
    const ids = new Set(['Inside']), after = { ...before, layout: moveNodesLayoutOnly(before.executables, [], before.layout, ids, 0, 100) }
    passes = 0
    const settled = settleDroppedNodes(before, after, ids)
    expect(passes / 2).toBeLessThanOrEqual(4)
    expect(places(settled)['T1499']![1]).toBeGreaterThan(180 + 1_499 * 90)
  })

  it('keeps a container without a saved layout as wide as its tasks', () => {
    const auto = scope([exec('Box', [exec('One', undefined, 'Package\\Box'), exec('Two', undefined, 'Package\\Box')]), exec('Task')], {})
    const was = drawn(auto), one = was.nodeById.get('One')!, task = was.nodeById.get('Task')!
    const ids = new Set(['Task'])
    for (const state of [
      settleDroppedNodes(auto, reparentExecutables(auto, ids, 'Box', one.x + 10 - task.x, one.y + 20 - task.y).state, ids),
      addExecutableFromToolbox(auto, 'ScriptTask', { x: one.x + 10, y: one.y + 20 }, 'Box').state
    ]) {
      const scene = drawn(state), box = scene.nodeById.get('Box')!
      expect(box).toMatchObject({ x: was.nodeById.get('Box')!.x, width: was.nodeById.get('Box')!.width })
      expect(scene.nodeById.get('Two')).toMatchObject({ x: was.nodeById.get('Two')!.x, y: was.nodeById.get('Two')!.y })
      expect(box.height).toBeGreaterThan(was.nodeById.get('Box')!.height)
    }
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

      const ids = new Set([`T${random(8)}`]), except = [...ids]
      const dragged = settleDroppedNodes(before, { ...before, layout: moveNodesLayoutOnly(tasks, [], before.layout, ids, random(600) - 300, random(400) - 200) }, ids)
      expect(places(dragged, except), `drag in round ${round}`).toEqual(places(before, except))
    }
  })

  // A package from Visual Studio has 42 px tasks at a 66 px pitch, so every task is drawn below its saved place.
  const compactTask = (y: number) => ({ x: 100, y, width: 150, height: 42 })

  it('leaves a compact column alone when a task leaves it for a container', () => {
    const column = scope([exec('A'), exec('B'), exec('C'), exec('D'), exec('Box', [exec('Inside', undefined, 'Package\\Box')])], {
      'Package\\A': compactTask(60), 'Package\\B': compactTask(126), 'Package\\C': compactTask(192), 'Package\\D': compactTask(258),
      'Package\\Box': { x: 700, y: 60, width: 600, height: 500 }, 'Package\\Box\\Inside': saved(740, 130)
    })
    expect(places(column)['D']![1]).toBeGreaterThan(258)
    const b = drawn(column).nodeById.get('B')!
    const moved = settleDroppedNodes(column, reparentExecutables(column, new Set(['B']), 'Box', 740 - b.x, 400 - b.y).state, new Set(['B']))
    expect(drawn(moved).nodeById.get('B')).toMatchObject({ parentId: 'Box', x: 740, y: 400 })
    expect(places(moved, ['B'])).toEqual(places(column, ['B']))
  })

  it('leaves a container and its tasks where they are when the task above is dropped into it', () => {
    const nested = scope([exec('Top'), exec('Box', [exec('Inside', undefined, 'Package\\Box')]), exec('Below')], {
      'Package\\Top': compactTask(60), 'Package\\Box': { x: 100, y: 126, width: 600, height: 400 }, 'Package\\Box\\Inside': compactTask(190), 'Package\\Below': compactTask(560)
    })
    const top = drawn(nested).nodeById.get('Top')!, box = drawn(nested).nodeById.get('Box')!
    expect(box.y).toBeGreaterThan(126)
    const moved = settleDroppedNodes(nested, reparentExecutables(nested, new Set(['Top']), 'Box', 400 - top.x, box.y + 250 - top.y).state, new Set(['Top']))
    expect(drawn(moved).nodeById.get('Top')!.parentId).toBe('Box')
    expect(places(moved, ['Top'])).toEqual(places(nested, ['Top']))
  })

  it('keeps the tasks after a container below it when a task was added while it was collapsed', () => {
    const after = (from: string, to: string) => ({ id: `${from}-${to}`, fromRefId: `Package\\${from}`, toRefId: `Package\\${to}`, value: 'Success', evalOp: 'Constraint', logicalAnd: true }) as unknown as GraphScopeState['precedenceConstraints'][number]
    const inside = (count: number) => Array.from({ length: count }, (_, index) => exec(`In${index}`, undefined, 'Package\\Box'))
    for (const size of [1, 2, 4]) for (const at of [{ x: 70, y: 60 }, { x: 300, y: 900 }, { x: 900, y: 40 }]) {
      // One task after the container, and two in a row with a last one below them.
      for (const [names, links] of [[['Next'], [after('Box', 'Next')]], [['One', 'Two', 'Last'], [after('Box', 'One'), after('Box', 'Two'), after('One', 'Last'), after('Two', 'Last')]]] as const) {
        let state: GraphScopeState = { ...scope([exec('Box', inside(size)), ...names.map(name => exec(name))], {}), precedenceConstraints: links }
        const toggle = () => { state = { ...state, layout: toggleContainerCollapsedLayoutOnly(state.executables, links, state.layout, 'Box') } }
        toggle()
        const collapsed = places(state), added = addExecutableFromToolbox(state, 'ScriptTask', at, null)
        state = added.state
        expect(places(state, [added.created.id])).toEqual(collapsed)
        toggle()
        const scene = drawn(state), box = scene.nodeById.get('Box')!, label = `${names.join()} after ${size}, added at ${at.x},${at.y}`
        expect(box, label).toMatchObject({ x: collapsed['Box']![0], y: collapsed['Box']![1] })
        for (const name of names) expect(scene.nodeById.get(name)!.y, `${name}: ${label}`).toBeGreaterThanOrEqual(box.y + box.height + 26)
        if (names.length > 1) {
          expect(scene.nodeById.get('One')!.y, label).toBe(scene.nodeById.get('Two')!.y)
          expect(scene.nodeById.get('Last')!.y, label).toBeGreaterThan(scene.nodeById.get('Two')!.y + 64)
        }
        toggle()
        expect(places(state, [added.created.id]), label).toEqual(collapsed)
      }
    }
  })

  it('moves a task to the side of an expanded container that it was on', () => {
    const beside = scope([exec('Box', [exec('Inside', undefined, 'Package\\Box')]), exec('Right'), exec('Edge')], {
      'Package\\Box': { x: 0, y: 0, width: 500, height: 700 }, 'Package\\Box\\Inside': saved(24, 46), 'Package\\Right': saved(260, 10), 'Package\\Edge': saved(480, 400)
    })
    expect(places(beside, ['Box', 'Inside'])).toEqual({ Right: [526, 10], Edge: [526, 400] })
  })

  it('returns every task to its place when a container in a compact package collapses and expands, however often', () => {
    const above = scope([exec('Top'), exec('Box', [exec('Inside', undefined, 'Package\\Box')]), exec('Below')], {
      'Package\\Top': compactTask(60), 'Package\\Box': { x: 100, y: 126, width: 300, height: 200 }, 'Package\\Box\\Inside': compactTask(190), 'Package\\Below': compactTask(350)
    })
    const inner = scope([exec('Top'), exec('Out', [exec('Box', [exec('Leaf', undefined, 'Package\\Out\\Box')], 'Package\\Out'), exec('Side', undefined, 'Package\\Out')])], {
      'Package\\Top': compactTask(60), 'Package\\Out': { x: 100, y: 126, width: 500, height: 400 }, 'Package\\Out\\Box': { x: 120, y: 180, width: 300, height: 200 },
      'Package\\Out\\Box\\Leaf': { ...compactTask(240), x: 140 }, 'Package\\Out\\Side': { ...compactTask(410), x: 120 }
    })
    for (const start of [above, inner]) {
      const boxes = (state: GraphScopeState) => drawn(state).nodes.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }))
      const toggle = drawn(start).nodeById.get('Box')!.collapseButtonRect
      let state = start
      for (let round = 0; round < 6; round++) {
        state = { ...state, layout: toggleContainerCollapsedLayoutOnly(state.executables, [], state.layout, 'Box') }
        expect(drawn(state).nodeById.get('Box')!.collapseButtonRect, `toggle ${round}`).toEqual(toggle)
        if (round % 2) expect(boxes(state), `toggle ${round}`).toEqual(boxes(start))
      }
    }
  })

  it('expands a collapsed container where it was dragged to, with its tasks at the same place in it', () => {
    const inside = [exec('One', undefined, 'Package\\Box'), exec('Two', undefined, 'Package\\Box')]
    for (const above of [3, 5, 10]) {
      const top = 60 + above * 66, tasks = Array.from({ length: above }, (_, index) => exec(`T${index}`))
      const column = scope([...tasks, exec('Box', inside), exec('Other', [])], {
        ...Object.fromEntries(tasks.map((task, index) => [task.refId, compactTask(60 + index * 66)])),
        'Package\\Box': { x: 100, y: top, width: 300, height: 200 }, 'Package\\Box\\One': { ...compactTask(top + 46), x: 124 }, 'Package\\Box\\Two': { ...compactTask(top + 112), x: 124 },
        'Package\\Other': { x: 1_000, y: 60, width: 900, height: 900 }
      })
      const toggle = (state: GraphScopeState): GraphScopeState => ({ ...state, layout: toggleContainerCollapsedLayoutOnly(state.executables, [], state.layout, 'Box') })
      const shape = (state: GraphScopeState) => {
        const { nodeById } = drawn(state), box = nodeById.get('Box')!
        return [box.width, box.height, ...['One', 'Two'].map(id => [nodeById.get(id)!.x - box.x, nodeById.get(id)!.y - box.y])]
      }
      expect(drawn(column).nodeById.get('Box')!.y).toBeGreaterThan(top)
      const collapsed = toggle(column), ids = new Set(['Box'])
      const move = (dx: number, dy: number, by = moveNodesLayoutOnly) => ({ ...collapsed, layout: by(collapsed.executables, [], collapsed.layout, ids, dx, dy) })
      const box = drawn(collapsed).nodeById.get('Box')!
      for (const [name, moved] of [
        ['to the side', settleDroppedNodes(collapsed, move(400, 0), ids)],
        ['down', settleDroppedNodes(collapsed, move(0, 40), ids)],
        ['by a key', move(0, 8, nudgeNodesLayoutOnly)],
        ['into a container', settleDroppedNodes(collapsed, reparentExecutables(collapsed, ids, 'Other', 1_100 - box.x, 200 - box.y).state, ids)]
      ] as const) {
        const expanded = toggle(moved)
        expect(drawn(expanded).nodeById.get('Box')!.collapseButtonRect, `${name}, below ${above}`).toEqual(drawn(moved).nodeById.get('Box')!.collapseButtonRect)
        expect(shape(expanded), `${name}, below ${above}`).toEqual(shape(column))
      }
    }
  })

  it('moves a task by a key only as far as asked, also in a container that is drawn away from its saved position', () => {
    const nested = scope([exec('Top'), exec('Box', [exec('One', undefined, 'Package\\Box'), exec('Two', undefined, 'Package\\Box')])], {
      'Package\\Top': compactTask(60), 'Package\\Box': { x: 100, y: 126, width: 300, height: 200 }, 'Package\\Box\\One': { ...compactTask(180), x: 124 }, 'Package\\Box\\Two': { ...compactTask(246), x: 124 }
    })
    const { One: [x, y] } = places(nested) as { One: number[] }
    expect(drawn(nested).nodeById.get('Box')!.y).toBeGreaterThan(126)
    for (const ids of [['One'], ['Box'], ['Box', 'One']]) {
      const nudged = { ...nested, layout: nudgeNodesLayoutOnly(nested.executables, [], nested.layout, new Set(ids), 0, 8) }
      expect(places(nudged)['One'], ids.join()).toEqual([x, y! + 8])
    }
  })

  /** Containers named C and tasks named T, `[name, x, y, tasks inside, collapsed]`, all with 42 px tasks at a 66 px pitch. */
  const crowded = (items: readonly (readonly [name: string, x: number, y: number, inside?: number, collapsed?: boolean])[], outer = '') => {
    const nodes: Record<string, SsisNodeGeometryDto> = {}, parent = outer ? `Package\\${outer}` : 'Package'
    const list = items.map(([name, x, y, inside, collapsed]) => {
      const ref = `${parent}\\${name}`
      if (inside === undefined) { nodes[ref] = { ...compactTask(y), x }; return exec(name, undefined, parent) }
      nodes[ref] = { x, y, width: 300, height: 70 + inside * 66, collapsed: !!collapsed }
      return exec(name, Array.from({ length: inside }, (_, index) => {
        nodes[`${ref}\\${name}${index}`] = { ...compactTask(y + 46 + index * 66), x: x + 24 }
        return exec(`${name}${index}`, undefined, ref)
      }), parent)
    })
    if (!outer) return scope(list, nodes)
    return scope([exec('Above'), exec(outer, list), exec('Below')], { ...nodes, [parent]: { x: 10, y: -10, width: 400, height: 300 }, 'Package\\Above': compactTask(-66), 'Package\\Below': compactTask(500) })
  }
  const picture = (state: GraphScopeState) => drawn(state).nodes.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }))
  const toggled = (state: GraphScopeState, id: string): GraphScopeState => ({ ...state, layout: toggleContainerCollapsedLayoutOnly(state.executables, [], state.layout, id) })

  const pressed = (state: GraphScopeState, id: string, dx: number, dy: number): GraphScopeState => ({ ...state, layout: nudgeNodesLayoutOnly(state.executables, [], state.layout, new Set([id]), dx, dy) })

  it('stops a task moved by keys where its container meets another card, and moves it back at once', () => {
    for (const [name, neighbour, dx, dy] of [['above', [330, -60], 0, -8], ['on the left', [64, 60], -8, 0]] as const) {
      const positions = { 'Package\\Box': { x: 330, y: 60, width: 276, height: 220 }, 'Package\\Box\\One': saved(354, 106), 'Package\\Next': saved(neighbour[0], neighbour[1]) }
      for (const nodes of [positions, { 'Package\\Next': positions['Package\\Next'], 'Package\\Box\\One': positions['Package\\Box\\One'] }]) {
        let state = scope([exec('Next'), exec('Box', [exec('One', undefined, 'Package\\Box')])], nodes)
        const start = places(state)
        for (let press = 0; press < 30; press++) state = pressed(state, 'One', dx, dy)
        const stopped = places(state)
        expect(stopped['Next'], name).toEqual(neighbour)
        const box = drawn(state).nodeById.get('Box')!
        expect(dy ? box.y - (neighbour[1] + 64) : box.x - (neighbour[0] + 228), name).toBeGreaterThanOrEqual(20)
        expect(dy ? box.y - (neighbour[1] + 64) : box.x - (neighbour[0] + 228), name).toBeLessThan(28)
        // A press without room leaves nothing to save or undo.
        expect(pressed(state, 'One', dx, dy).layout, name).toBe(state.layout)
        expect(places(pressed(state, 'One', -dx, -dy))['One'], name).toEqual([stopped['One']![0]! - dx, stopped['One']![1]! - dy])
        // A large step goes as far as there is room.
        const large = places(pressed(scope(state.executables, nodes), 'One', dx * 5, dy * 5))
        expect(large['Next'], name).toEqual(neighbour)
        expect((large['One']![0]! - start['One']![0]!) * dx + (large['One']![1]! - start['One']![1]!) * dy, name).toBeGreaterThan(0)
      }
    }
  })

  it('moves a task by a key in a container that another one without a saved position pushes aside', () => {
    const state = scope([exec('Left', [exec('One', undefined, 'Package\\Left')]), exec('Right', [exec('Two', undefined, 'Package\\Right')])], {
      'Package\\Left\\One': saved(524, 98), 'Package\\Right\\Two': saved(24, 166)
    })
    const { One: [x, y] } = places(state) as { One: number[] }
    expect(x).toBeGreaterThan(524)
    expect(places(pressed(state, 'One', 0, -8))).toEqual({ ...places(state), One: [x, y! - 8], Left: [places(state)['Left']![0], places(state)['Left']![1]! - 8] })
  })

  it('moves a task by keys one step or not at all, whatever its container meets', () => {
    let seed = 7
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit }
    for (let round = 0; round < 300; round++) {
      const items = Array.from({ length: 3 + random(5) }, (_, index) => {
        const x = 40 + random(4) * 180, y = 40 + random(8) * 66
        return index === 0 || random(3) === 0 ? [`C${index}`, x, y, 1] as const : [`T${index}`, x, y] as const
      })
      const start = crowded(items, round % 2 ? 'Out' : '')
      // Some cards have no saved position, so an automatic layout places them.
      let state = scope(start.executables, Object.fromEntries(Object.entries(start.layout.nodes).filter(([key]) => key.endsWith('C00') || random(4) > 0)))
      const [dx, dy] = ([[8, 0], [-8, 0], [0, 8], [0, -8]] as const)[random(4)]!
      let [x, y] = places(state)['C00']!
      for (let press = 0; press < 24; press++) {
        const back = press >= 16 ? -1 : 1
        state = pressed(state, 'C00', dx * back, dy * back)
        const [nextX, nextY] = places(state)['C00']!
        const step = [nextX! - x!, nextY! - y!]
        if (press === 16 || step[0] || step[1]) expect(step.map(value => value + 0), `round ${round}, press ${press}`).toEqual([dx * back + 0, dy * back + 0])
        ;[x, y] = [nextX, nextY]
      }
    }
  })

  it('expands a container among others in place, and gives the picture back when it collapses', () => {
    // C5 is saved above C0 and drawn below its header, because C8 is in the way.
    const start = crowded([['C0', 580, 436, 2, true], ['C5', 400, 370, 3, true], ['C8', 220, 172, 3]])
    expect(places(start)).toMatchObject({ C0: [580, 436], C5: [400, 512] })
    const expanded = toggled(start, 'C0')
    expect(places(expanded)).toMatchObject({ C0: [580, 436], C5: [400, 686], C8: [220, 172] })
    expect(picture(toggled(expanded, 'C0'))).toEqual(picture(start))
    expect(picture(toggled(toggled(expanded, 'C0'), 'C0'))).toEqual(picture(expanded))
  })

  it('makes room beside a container that expands next to a higher expanded one', () => {
    const start = crowded([['C7', 32, 260, 1, true], ['C4', 337, 110, 2]]), expanded = toggled(start, 'C7')
    expect(places(expanded)).toMatchObject({ C7: [32, 260], C4: [358, 110] })
    expect(places(toggled(expanded, 'C7'))).toMatchObject({ C7: [32, 260] })
  })

  it('never moves the container that collapses or expands, whatever the arrangement', () => {
    let seed = 5
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit }
    for (let round = 0; round < 400; round++) {
      const grid = round % 2 === 0
      const items = Array.from({ length: 3 + random(8) }, (_, index) => {
        const x = grid ? 40 + random(6) * 180 : random(1_000), y = grid ? 40 + random(8) * 66 : random(900)
        return index === 0 || random(3) === 0 ? [`C${index}`, x, y, 1 + random(4), random(2) === 0] as const : [`T${index}`, x, y] as const
      })
      const start = crowded(items, round % 4 < 2 ? '' : 'Out'), before = drawn(start).nodeById.get('C0')!, pictures = [picture(start)]
      let state = start
      for (let click = 1; click <= 3; click++) {
        state = toggled(state, 'C0')
        expect(drawn(state).nodeById.get('C0')!.collapseButtonRect, `round ${round}, click ${click}`).toEqual(before.collapseButtonRect)
        pictures.push(picture(state))
      }
      if (!before.collapsed) expect(pictures[2], `round ${round}`).toEqual(pictures[0])
      expect(pictures[3], `round ${round}`).toEqual(pictures[1])
    }
  })
})

describe('connecting and deleting without a saved layout', () => {
  const inBox = ['A', 'B', 'C'].map(name => exec(name, undefined, 'Package\\Box'))
  const flow = scope([exec('First'), exec('Box', inBox), exec('Last')], {})

  it.each([['in a container', 'A', 'B'], ['at the top', 'First', 'Last']])('only draws the line of a constraint %s, and only takes it away', (_name, from, to) => {
    const wired = addPrecedenceConstraint(flow, from, to)
    expect(places(wired.state)).toEqual(places(flow))
    const box = (state: GraphScopeState) => { const { width, height } = drawn(state).nodeById.get('Box')!; return [width, height] }
    expect(box(wired.state)).toEqual(box(flow))
    const lineOnly = { ...wired.state, layout: flow.layout }
    // Without a saved place, the constraint lays the tasks out differently.
    expect(places(lineOnly)).not.toEqual(places(flow))
    expect(places(deleteGraphSelection(lineOnly, new Set(), new Set([wired.created!.id])))).toEqual(places(lineOnly))
    expect(places(deleteGraphSelection(lineOnly, new Set([from]), new Set()))).toEqual(places(lineOnly, [from]))
  })

  it.each([['a task', ['First'], ['Box', 'A', 'B', 'C', 'Last']], ['a container', ['Box'], ['First', 'Last']]])('saves no place for %s that is deleted', (_name, deleted, left) => {
    const wired = { ...addPrecedenceConstraint(flow, 'First', 'Box').state, layout: flow.layout }
    const { layout } = deleteGraphSelection(wired, new Set(deleted), new Set())
    const saved = left.map(id => drawn(flow).nodeById.get(id)!.executable.refId)
    expect(Object.keys(layout.nodes).sort()).toEqual(saved.sort())
  })

  it('leaves the package as it is when the tasks are connected already', () => {
    const wired = addPrecedenceConstraint(flow, 'A', 'B').state
    expect(addPrecedenceConstraint(wired, 'A', 'B').state).toBe(wired)
  })
})

describe('dropping on the Data Flow canvas', () => {
  const task = 'Package\\DFT'
  const empty = { components: [], paths: [], layout: { nodes: {}, annotations: [] }, tracesByLineageId: {}, diagnostics: [] } satisfies DataFlowModelState
  const source = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 80 }, task).state
  const flow = addDataFlowComponentFromToolbox(source, 'OleDbDestination', { x: 460, y: 80 }, task).state
  it('starts new native components with a default branch, a working count and no flat file destination output', () => {
    const add = (kind: 'FlatFileDestination' | 'ConditionalSplit' | 'Aggregate') =>
      toComponentEdits(addDataFlowComponentFromToolbox(empty, kind, { x: 20, y: 40 }, task).state.components)[0]!
    expect(add('FlatFileDestination').outputDetails ?? []).toHaveLength(0)
    expect(add('ConditionalSplit').outputDetails?.[0]?.properties).toMatchObject([{ name: 'IsDefaultOut', value: 'true' }])
    expect(add('Aggregate').outputDetails?.[0]?.outputColumns).toMatchObject([{
      name: 'RowCount', dataType: 'ui8', properties: [{ name: 'AggregationType', value: '2' }]
    }])
  })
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

  it('only draws the line of a path without a saved layout, and only takes it away', () => {
    const sorts = [1, 2].reduce(state => addDataFlowComponentFromToolbox(state, 'Sort', { x: 0, y: 400 }, task).state, flow)
    const auto = { ...sorts, layout: empty.layout }, all = (state: DataFlowModelState) => scene(state).components.map(({ id, x, y }) => [id, x, y])
    const [, , from, to] = auto.components.map(component => component.id) as [string, string, string, string]
    const wired = addDataFlowPath(auto, from, false, to, task)
    expect(all(wired.state)).toEqual(all(auto))
    const lineOnly = { ...wired.state, layout: empty.layout }
    expect(all(lineOnly)).not.toEqual(all(auto))
    expect(all(deleteDataFlowSelection(lineOnly, new Set(), new Set([wired.created!.id])))).toEqual(all(lineOnly))
    expect(all(deleteDataFlowSelection(lineOnly, new Set([from]), new Set()))).toEqual(all(lineOnly).filter(([id]) => id !== from))
  })

  it('never moves the components a dragged one leaves behind, whatever the arrangement', () => {
    let seed = 7, crowded: DataFlowModelState = empty
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit }
    for (let index = 0; index < 8; index++) crowded = addDataFlowComponentFromToolbox(crowded, 'Sort', { x: 0, y: 0 }, task).state
    for (let round = 0; round < 60; round++) {
      const nodes = Object.fromEntries(crowded.components.map(component => [component.refId, { x: random(800), y: random(600), width: 150, height: 42 }]))
      const before = { ...crowded, layout: { nodes, annotations: [] } }, dragged = crowded.components[random(8)]!.id, ids = new Set([dragged])
      const after = settleDroppedComponents(before, { ...before, layout: moveComponentsLayoutOnly(before.components, [], before.layout, ids, random(600) - 300, random(600) - 300) }, ids)
      const rest = (state: DataFlowModelState) => scene(state).components.flatMap(({ id, x, y }) => id === dragged ? [] : [[id, x, y]])
      expect(rest(after), `round ${round}`).toEqual(rest(before))
    }
  })

  it('UI-018: inserting OLE DB Source, Lookup, and OLE DB Destination with Save after each never shifts any existing or saved component', () => {
    const col = (compId: string, compName: string, name: string, isErrorColumn = false): SsisDataFlowColumnDto => ({
      lineageId: `${compId}.Columns[${name}]`,
      name,
      dataType: 'i4',
      formattedType: 'i4',
      componentId: compId,
      componentName: compName,
      originComponentId: compId,
      originComponentName: compName,
      isErrorColumn,
      isRenamed: false,
      hasBrokenLineage: false
    })

    const backendCanonicalize = (components: readonly SsisDataFlowComponentDto[]): readonly SsisDataFlowComponentDto[] =>
      components.map(comp => {
        const errOut = comp.outputs.find(o => o.isErrorOut)
        if (!errOut) return comp
        const hasErrCode = comp.columns.some(c => c.name === 'ErrorCode')
        const hasErrCol = comp.columns.some(c => c.name === 'ErrorColumn')
        if (hasErrCode && hasErrCol) return comp
        return {
          ...comp,
          columns: [
            ...comp.columns,
            ...(hasErrCode ? [] : [{
              lineageId: `${errOut.refId}.Columns[ErrorCode]`,
              name: 'ErrorCode',
              dataType: 'i4',
              formattedType: 'i4',
              componentId: comp.id,
              componentName: comp.name,
              originComponentId: comp.id,
              originComponentName: comp.name,
              isErrorColumn: true,
              isRenamed: false,
              hasBrokenLineage: false
            }]),
            ...(hasErrCol ? [] : [{
              lineageId: `${errOut.refId}.Columns[ErrorColumn]`,
              name: 'ErrorColumn',
              dataType: 'i4',
              formattedType: 'i4',
              componentId: comp.id,
              componentName: comp.name,
              originComponentId: comp.id,
              originComponentName: comp.name,
              isErrorColumn: true,
              isRenamed: false,
              hasBrokenLineage: false
            }])
          ]
        }
      })

    const positionsOf = (state: DataFlowModelState) =>
      Object.fromEntries(scene(state).components.map(c => [c.component.name, [c.x, c.y]]))

    // Seed a LoadSales-style Data Flow: Src Orders -> Calc NetAmount -> Dst FactSales
    const srcOrdersId = `${task}\\Src Orders`
    const calcNetId = `${task}\\Calc NetAmount`
    const dstSalesId = `${task}\\Dst FactSales`
    const seed: DataFlowModelState = {
      components: [
        {
          id: srcOrdersId, refId: srcOrdersId, name: 'Src Orders', componentClassId: 'Microsoft.OLEDBSource',
          kind: 'OleDbSource', role: 'Source', displayLabel: 'OLE DB Source',
          inputs: [],
          outputs: [
            { id: `${srcOrdersId}.Outputs[Out]`, refId: `${srcOrdersId}.Outputs[Out]`, name: 'Out', isErrorOut: false, columnCount: 2 },
            { id: `${srcOrdersId}.Outputs[Err]`, refId: `${srcOrdersId}.Outputs[Err]`, name: 'Err', isErrorOut: true, columnCount: 2 }
          ],
          columns: [col(srcOrdersId, 'Src Orders', 'OrderId'), col(srcOrdersId, 'Src Orders', 'Qty'), col(srcOrdersId, 'Src Orders', 'ErrorCode', true), col(srcOrdersId, 'Src Orders', 'ErrorColumn', true)]
        },
        {
          id: calcNetId, refId: calcNetId, name: 'Calc NetAmount', componentClassId: 'Microsoft.DerivedColumn',
          kind: 'DerivedColumn', role: 'Transform', displayLabel: 'Derived Column',
          inputs: [{ id: `${calcNetId}.Inputs[In]`, refId: `${calcNetId}.Inputs[In]`, name: 'In', isErrorOut: false, columnCount: 2 }],
          outputs: [
            { id: `${calcNetId}.Outputs[Out]`, refId: `${calcNetId}.Outputs[Out]`, name: 'Out', isErrorOut: false, columnCount: 1 },
            { id: `${calcNetId}.Outputs[Err]`, refId: `${calcNetId}.Outputs[Err]`, name: 'Err', isErrorOut: true, columnCount: 2 }
          ],
          columns: [col(calcNetId, 'Calc NetAmount', 'NetAmount'), col(calcNetId, 'Calc NetAmount', 'ErrorCode', true), col(calcNetId, 'Calc NetAmount', 'ErrorColumn', true)]
        },
        {
          id: dstSalesId, refId: dstSalesId, name: 'Dst FactSales', componentClassId: 'Microsoft.OLEDBDestination',
          kind: 'OleDbDestination', role: 'Destination', displayLabel: 'OLE DB Destination',
          inputs: [{ id: `${dstSalesId}.Inputs[In]`, refId: `${dstSalesId}.Inputs[In]`, name: 'In', isErrorOut: false, columnCount: 2 }],
          outputs: [{ id: `${dstSalesId}.Outputs[Err]`, refId: `${dstSalesId}.Outputs[Err]`, name: 'Err', isErrorOut: true, columnCount: 2 }],
          columns: [col(dstSalesId, 'Dst FactSales', 'OrderId'), col(dstSalesId, 'Dst FactSales', 'NetAmount'), col(dstSalesId, 'Dst FactSales', 'ErrorCode', true), col(dstSalesId, 'Dst FactSales', 'ErrorColumn', true)]
        }
      ],
      paths: [],
      layout: {
        nodes: {
          [srcOrdersId]: { x: 48, y: 180, width: 246, height: 108 },
          [calcNetId]: { x: 430, y: 180, width: 246, height: 108 },
          [dstSalesId]: { x: 812, y: 180, width: 246, height: 108 }
        },
        annotations: []
      },
      tracesByLineageId: {},
      diagnostics: []
    }

    const hist = new DataFlowHistory(seed)
    const initialPositions = positionsOf(hist.current)

    // 1. Insert OLE DB Source near Calc NetAmount (reproducing toolbox double-click at ~58% zoom), then Save Data Flow
    const step1 = addDataFlowComponentFromToolbox(hist.current, 'OleDbSource', { x: 450, y: 160 }, task)
    expect(step1.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    expect(step1.created.columns.every(c => c.isErrorColumn)).toBe(true)
    hist.pushLogical(step1.state)
    const beforeSave1 = positionsOf(hist.current)
    expect(beforeSave1['Src Orders']).toEqual(initialPositions['Src Orders'])
    expect(beforeSave1['Calc NetAmount']).toEqual(initialPositions['Calc NetAmount'])
    expect(beforeSave1['Dst FactSales']).toEqual(initialPositions['Dst FactSales'])

    hist.markLogicalSaved()
    hist.markLayoutSaved()
    hist.replaceCanonicalModelInPlace({ components: backendCanonicalize(hist.current.components) })
    expect(positionsOf(hist.current)).toEqual(beforeSave1)

    // 2. Insert Lookup, then Save Data Flow
    const step2 = addDataFlowComponentFromToolbox(hist.current, 'Lookup', { x: 470, y: 180 }, task)
    expect(step2.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    hist.pushLogical(step2.state)
    const beforeSave2 = positionsOf(hist.current)
    for (const [name, pos] of Object.entries(beforeSave1)) {
      expect(beforeSave2[name], `after Lookup insert, ${name} should not move`).toEqual(pos)
    }

    hist.markLogicalSaved()
    hist.markLayoutSaved()
    hist.replaceCanonicalModelInPlace({ components: backendCanonicalize(hist.current.components) })
    expect(positionsOf(hist.current)).toEqual(beforeSave2)

    // 3. Insert OLE DB Destination, then Save Data Flow
    const step3 = addDataFlowComponentFromToolbox(hist.current, 'OleDbDestination', { x: 490, y: 200 }, task)
    expect(step3.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    hist.pushLogical(step3.state)
    const beforeSave3 = positionsOf(hist.current)
    for (const [name, pos] of Object.entries(beforeSave2)) {
      expect(beforeSave3[name], `after OLE DB Destination insert, ${name} should not move`).toEqual(pos)
    }

    hist.markLogicalSaved()
    hist.markLayoutSaved()
    hist.replaceCanonicalModelInPlace({ components: backendCanonicalize(hist.current.components) })
    expect(positionsOf(hist.current)).toEqual(beforeSave3)

    // 4. Simulate closing and reopening the saved package from persisted layout + canonical components
    const reopened = buildDataFlowScene(hist.current.components, hist.current.paths, hist.current.layout)
    expect(Object.fromEntries(reopened.components.map(c => [c.component.name, [c.x, c.y]]))).toEqual(beforeSave3)
  })

  it('UI-018: populates ErrorCode/ErrorColumn matching backend across insert helpers, keeps data paths error-free, and cascades rename', () => {
    const ext = addDataFlowExtensionFromToolbox(empty, {
      id: 'ext-1',
      name: 'Azure Source',
      creationName: 'Acme.AzureSource, Acme',
      role: 'source',
      isThirdParty: true
    }, { x: 40, y: 80 }, task)
    expect(ext.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    expect(ext.state.layout.nodes[ext.created.refId]?.height).toBeGreaterThan(56)

    const libScript = addLibraryScriptComponentToDataFlow(ext.state, {
      displayName: 'Normalize',
      vstaProjectName: 'SC_0123456789abcdef0123456789abcdef'
    }, { x: 440, y: 80 }, task)
    expect(libScript.created.outputs.some(o => o.isErrorOut)).toBe(true)
    expect(libScript.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    expect(libScript.state.layout.nodes[libScript.created.refId]?.height).toBeGreaterThan(56)

    // Non-error components (Sort, CopyColumn) have no error output or error columns
    const sort = addDataFlowComponentFromToolbox(empty, 'Sort', { x: 40, y: 80 }, task)
    expect(sort.created.columns).toHaveLength(0)
    expect(sort.state.layout.nodes[sort.created.refId]?.height).toBe(56)
    const copyCol = addDataFlowComponentFromToolbox(empty, 'CopyColumn', { x: 40, y: 80 }, task)
    expect(copyCol.created.outputs.some(o => o.isErrorOut)).toBe(false)
    expect(copyCol.created.columns).toHaveLength(0)
    expect(copyCol.state.layout.nodes[copyCol.created.refId]?.height).toBe(56)

    // ScriptComponent (Transform) starts with ErrorCode/ErrorColumn (86 px) and settles clear of neighbours
    const scriptTx = addDataFlowComponentFromToolbox(flow, 'ScriptComponent', { x: 420, y: 60 }, task)
    expect(scriptTx.created.columns.map(c => c.name)).toEqual(['ErrorCode', 'ErrorColumn'])
    expect(scriptTx.state.layout.nodes[scriptTx.created.refId]?.height).toBe(86)
    const [firstPlaced, secondPlaced, scriptPlaced] = scene(scriptTx.state).components
    expect(at(scriptTx.state)).toEqual([[40, 80], [460, 80]])
    expect(meets(scriptPlaced!, firstPlaced!) || meets(scriptPlaced!, secondPlaced!)).toBe(false)

    // Data path from a newly inserted source carries no error columns; error path does
    const s = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 80 }, task)
    const d = addDataFlowComponentFromToolbox(s.state, 'OleDbDestination', { x: 460, y: 80 }, task)
    const dataPath = addDataFlowPath(d.state, s.created.id, false, d.created.id, task)
    expect(dataPath.created?.carriedLineageIds).toEqual([])
    const errPath = addDataFlowPath(d.state, s.created.id, true, d.created.id, task)
    expect(errPath.created?.carriedLineageIds).toHaveLength(2)

    // Renaming a component cascades its error column lineageIds, downstream columns, tracesByLineageId, diagnostics, and path carriedLineageIds
    const errColLid = s.created.columns[0]!.lineageId
    const withLineage: DataFlowModelState = {
      ...errPath.state,
      components: errPath.state.components.map(c => c.id === d.created.id
        ? { ...c, columns: [...c.columns, { ...s.created.columns[0]!, componentId: d.created.id, componentName: d.created.name }] }
        : c),
      tracesByLineageId: {
        [errColLid]: {
          lineageId: errColLid,
          columnName: 'ErrorCode',
          formattedType: 'i4',
          originComponentId: s.created.id,
          originComponentName: s.created.name,
          upstreamComponentIds: [s.created.id],
          downstreamComponentIds: [d.created.id],
          highlightedComponentIds: [s.created.id, d.created.id],
          highlightedPathIds: [errPath.created!.id],
          errorBranchPathIds: [errPath.created!.id],
          highlightedLineageIds: [errColLid],
          hops: [
            {
              componentId: s.created.id, componentName: s.created.name, componentRole: 'Source', componentKind: 'OleDbSource',
              hopKind: 'errorBranch', direction: 'selected', lineageId: errColLid, columnName: 'ErrorCode', dataType: 'i4', isErrorBranch: true
            }
          ],
          diagnostics: [{ code: 'W1', severity: 'warning', message: 'Warn', componentId: s.created.id, lineageId: errColLid }]
        }
      },
      diagnostics: [{ code: 'W1', severity: 'warning', message: 'Warn', componentId: s.created.id, lineageId: errColLid }]
    }
    const renamed = renameDataFlowComponent(withLineage, s.created.id, 'Orders Source')
    const renamedComp = renamed.components.find(c => c.id === s.created.id)!
    const downstreamComp = renamed.components.find(c => c.id === d.created.id)!
    const cascadedLid = renamedComp.columns[0]!.lineageId
    expect(cascadedLid.startsWith(`${task}\\Orders Source.`)).toBe(true)
    expect(renamedComp.columns.every(c => c.componentName === 'Orders Source' && c.originComponentName === 'Orders Source')).toBe(true)
    expect(downstreamComp.columns.some(c => c.lineageId === cascadedLid && c.originComponentName === 'Orders Source')).toBe(true)
    expect(renamed.paths[0]?.carriedLineageIds.every(id => id.startsWith(`${task}\\Orders Source.`))).toBe(true)
    expect(renamed.tracesByLineageId?.[cascadedLid]?.lineageId).toBe(cascadedLid)
    expect(renamed.tracesByLineageId?.[cascadedLid]?.originComponentName).toBe('Orders Source')
    expect(renamed.tracesByLineageId?.[cascadedLid]?.highlightedLineageIds).toEqual([cascadedLid])
    expect(renamed.tracesByLineageId?.[cascadedLid]?.hops[0]?.lineageId).toBe(cascadedLid)
    expect(renamed.tracesByLineageId?.[cascadedLid]?.diagnostics[0]?.lineageId).toBe(cascadedLid)
    expect(renamed.tracesByLineageId?.[errColLid]).toBeUndefined()
    expect(renamed.diagnostics?.[0]?.lineageId).toBe(cascadedLid)
    // The column whose trace is shown stays the traced one, and does so again when the rename is undone.
    expect(followLineageId(withLineage, renamed, errColLid)).toBe(cascadedLid)
    expect(followLineageId(renamed, withLineage, cascadedLid)).toBe(errColLid)
    expect(followLineageId(withLineage, { ...renamed, tracesByLineageId: {} }, errColLid)).toBeNull()
  })

  it('UI-018 safety net: replaceCanonicalModelInPlace moves only a component that grows on save, never its neighbours', () => {
    // ScriptComponent (Source) starts at 56 px tall with columns: [], placed right above Dst FactSales (gap = 44 px).
    // On save, backend adds ErrorCode/ErrorColumn (+30 px height), shrinking the gap to 14 px (< minY=36).
    const dst = addDataFlowComponentFromToolbox(empty, 'OleDbDestination', { x: 400, y: 200 }, task)
    const src = addDataFlowComponentFromToolbox(dst.state, 'ScriptComponent', { x: 400, y: 100 }, task, {
      scriptRole: 'Source',
      nameOverride: 'Script Source'
    })
    const hist = new DataFlowHistory(src.state)
    const beforeScene = scene(hist.current)
    const dstBefore = beforeScene.componentById.get(dst.created.id)!
    const srcBefore = beforeScene.componentById.get(src.created.id)!
    expect(srcBefore.height).toBe(56)
    expect(dstBefore).toMatchObject({ x: 400, y: 200 })

    const revBefore = hist.logicalRevision
    const grownSrc: SsisDataFlowComponentDto = {
      ...src.created,
      columns: [
        {
          lineageId: `${src.created.refId}.Outputs[Err].Columns[ErrorCode]`,
          name: 'ErrorCode', dataType: 'i4', formattedType: 'i4',
          componentId: src.created.id, componentName: src.created.name,
          originComponentId: src.created.id, originComponentName: src.created.name,
          isErrorColumn: true, isRenamed: false, hasBrokenLineage: false
        },
        {
          lineageId: `${src.created.refId}.Outputs[Err].Columns[ErrorColumn]`,
          name: 'ErrorColumn', dataType: 'i4', formattedType: 'i4',
          componentId: src.created.id, componentName: src.created.name,
          originComponentId: src.created.id, originComponentName: src.created.name,
          isErrorColumn: true, isRenamed: false, hasBrokenLineage: false
        }
      ]
    }
    hist.replaceCanonicalModelInPlace({
      components: hist.current.components.map(c => c.id === src.created.id ? grownSrc : c)
    })

    // H-14: logicalRevision & dirty state stay untouched
    expect(hist.logicalRevision).toBe(revBefore)
    expect(hist.isLogicalDirty).toBe(false)

    // Neighbour stays at exact prior (x, y); only the grown card moved to its nearest free spot
    const afterScene = scene(hist.current)
    const dstAfter = afterScene.componentById.get(dst.created.id)!
    const srcAfter = afterScene.componentById.get(src.created.id)!
    expect([dstAfter.x, dstAfter.y]).toEqual([dstBefore.x, dstBefore.y])
    expect(srcAfter.height).toBe(86)
    expect(srcAfter.y).toBe(dstBefore.y - 44 - 86)
    expect(meets(srcAfter, dstAfter)).toBe(false)

    // Reopening from the settled layout keeps every card at exact identical coordinates
    const reopened = buildDataFlowScene(hist.current.components, hist.current.paths, hist.current.layout)
    expect(reopened.componentById.get(dst.created.id)).toMatchObject({ x: dstBefore.x, y: dstBefore.y })
    expect(reopened.componentById.get(src.created.id)).toMatchObject({ x: srcAfter.x, y: srcAfter.y })
  })

  it('UI-018 safety net: settles multiple simultaneously grown cards, matches id/refId case-insensitively, and is a no-op when clear', () => {
    // Two 56px cards stacked directly above a fixed neighbour at y=300
    const makeBare = (name: string, x: number, y: number): { readonly comp: SsisDataFlowComponentDto; readonly node: SsisNodeGeometryDto } => {
      const id = `${task}\\${name}`
      return {
        comp: {
          id, refId: id, name, componentClassId: 'Microsoft.Sort', kind: 'Sort', role: 'Transform', displayLabel: 'Sort',
          inputs: [], outputs: [], columns: []
        },
        node: { x, y, width: 246, height: 56 }
      }
    }
    const g1 = makeBare('Grown 1', 200, 100)
    const g2 = makeBare('Grown 2', 200, 200)
    const neighbour = makeBare('Neighbour', 200, 300)
    const before: DataFlowModelState = {
      components: [g1.comp, g2.comp, neighbour.comp],
      paths: [],
      layout: { nodes: { [g1.comp.refId]: g1.node, [g2.comp.refId]: g2.node, [neighbour.comp.refId]: neighbour.node }, annotations: [] }
    }
    const addCols = (comp: SsisDataFlowComponentDto): SsisDataFlowComponentDto => ({
      ...comp,
      columns: [
        { lineageId: `${comp.id}.c1`, name: 'ColA', formattedType: 'i4', componentId: comp.id, componentName: comp.name, originComponentId: comp.id, originComponentName: comp.name, isErrorColumn: false, isRenamed: false, hasBrokenLineage: false },
        { lineageId: `${comp.id}.c2`, name: 'ColB', formattedType: 'i4', componentId: comp.id, componentName: comp.name, originComponentId: comp.id, originComponentName: comp.name, isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }
      ]
    })

    const grownBoth: DataFlowModelState = {
      ...before,
      components: [addCols(g1.comp), addCols(g2.comp), neighbour.comp]
    }
    const settled = settleGrownComponents(before, grownBoth)
    const afterScene = scene(settled)
    const nAfter = afterScene.componentById.get(neighbour.comp.id)!
    const g1After = afterScene.componentById.get(g1.comp.id)!
    const g2After = afterScene.componentById.get(g2.comp.id)!
    expect([nAfter.x, nAfter.y]).toEqual([200, 300])
    expect(meets(g1After, g2After)).toBe(false)
    expect(meets(g1After, nAfter)).toBe(false)
    expect(meets(g2After, nAfter)).toBe(false)

    // Case-insensitive id/refId canonicalization still recognizes existing neighbours and keeps them fixed
    const upperNeighbour: SsisDataFlowComponentDto = {
      ...neighbour.comp,
      id: neighbour.comp.id.toUpperCase(),
      refId: neighbour.comp.refId.toUpperCase()
    }
    const grownCaseDiff: DataFlowModelState = {
      ...before,
      components: [g1.comp, addCols(g2.comp), upperNeighbour]
    }
    const settledCase = settleGrownComponents(before, grownCaseDiff)
    const caseScene = scene(settledCase)
    expect([caseScene.componentById.get(upperNeighbour.id)!.x, caseScene.componentById.get(upperNeighbour.id)!.y]).toEqual([200, 300])
    expect([caseScene.componentById.get(g1.comp.id)!.x, caseScene.componentById.get(g1.comp.id)!.y]).toEqual([200, 100])

    // When a grown card has ample room below it, settleGrownComponents returns the original state reference unchanged
    const loneBefore: DataFlowModelState = {
      components: [g1.comp],
      paths: [],
      layout: { nodes: { [g1.comp.refId]: g1.node }, annotations: [] }
    }
    const loneAfter: DataFlowModelState = { ...loneBefore, components: [addCols(g1.comp)] }
    expect(settleGrownComponents(loneBefore, loneAfter)).toBe(loneAfter)
  })

  it('UI-018 safety net: knows a renamed component that comes back from the save under the id another one had', () => {
    const at = (id: string, name: string): SsisDataFlowComponentDto => ({
      id: `${task}\\${id}`, refId: `${task}\\${name}`, name, componentClassId: 'Microsoft.Sort', kind: 'Sort', role: 'Transform', displayLabel: 'Sort',
      inputs: [], outputs: [], columns: []
    })
    const node = (x: number, y: number): SsisNodeGeometryDto => ({ x, y, width: 246, height: 56 })
    // A became B and B became C, both not saved yet; C is saved with columns that make it taller.
    const hist = new DataFlowHistory({
      components: [at('A', 'B'), at('B', 'C')], paths: [],
      layout: { nodes: { [`${task}\\B`]: node(200, 200), [`${task}\\C`]: node(200, 100) }, annotations: [] }
    })
    const column = (name: string): SsisDataFlowColumnDto => ({
      lineageId: `${task}\\C.${name}`, name, formattedType: 'i4', componentId: `${task}\\C`, componentName: 'C', originComponentId: `${task}\\C`, originComponentName: 'C',
      isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
    })
    const opened = ['A', 'B'].map(id => hist.identityOf(`${task}\\${id}`))
    hist.replaceCanonicalModelInPlace({ components: [at('B', 'B'), { ...at('C', 'C'), columns: [column('ColA'), column('ColB')] }] })
    const [b, c] = scene(hist.current).components
    expect([b!.x, b!.y]).toEqual([200, 200])
    expect(c!.height).toBeGreaterThan(56)
    expect(c!.y + c!.height).toBeLessThan(200)
    expect(opened.map(identity => hist.componentOf(identity))).toEqual([b!.component, c!.component])
  })

  it('gives a component that a path holds in place no height of its columns, which would stay when they go', () => {
    const kinds = ['OleDbSource', 'DerivedColumn', 'DerivedColumn', 'DerivedColumn', 'DerivedColumn'] as const
    const added = kinds.reduce<DataFlowModelState>((state, kind) => addDataFlowComponentFromToolbox(state, kind, { x: 0, y: 400 }, task).state, { components: [], paths: [], layout: { nodes: {}, annotations: [] } })
    // Without saved places the paths decide where they are drawn.
    const drawn: DataFlowModelState = { ...added, layout: { nodes: {}, annotations: [] } }, ids = drawn.components.map(comp => comp.id)
    const connected = addDataFlowPath(drawn, ids[1]!, false, ids[2]!, task)
    const nodes = Object.values(connected.state.layout.nodes)
    expect(nodes.length).toBeGreaterThan(0)
    expect(nodes.map(node => node.height)).toEqual(nodes.map(() => 56))
    const places = (state: DataFlowModelState) => scene(state).components.map(({ id, x, y }) => [id, x, y])
    expect(places(deleteDataFlowSelection(connected.state, new Set(), new Set([connected.created!.id])))).toEqual(places(connected.state))
  })

  const columnOf = (comp: SsisDataFlowComponentDto, name: string): SsisDataFlowColumnDto => ({
    lineageId: `${comp.refId}.Outputs[Out].Columns[${name}]`, name, dataType: 'i4', formattedType: 'i4', componentId: comp.id, componentName: comp.name, originComponentId: comp.id, originComponentName: comp.name,
    isErrorColumn: false, isRenamed: false, hasBrokenLineage: false
  })
  const taller = (state: DataFlowModelState, ids: readonly string[], columns = 5): DataFlowModelState => ({
    ...state, components: state.components.map(comp => ids.includes(comp.id) ? { ...comp, columns: Array.from({ length: columns }, (_, index) => columnOf(comp, `Column number ${index}`)) } : comp)
  })
  const placesOf = (state: DataFlowModelState) => new Map(scene(state).components.map(comp => [comp.component.name, [comp.x, comp.y]]))
  const stacked = (kinds: readonly ('RowCount' | 'Multicast' | 'UnionAll' | 'Sort')[]) => kinds.reduce<{ readonly state: DataFlowModelState; readonly ids: readonly string[] }>((made, kind, index) => {
    const { state, created } = addDataFlowComponentFromToolbox(made.state, kind, { x: 100, y: 100 + index * 100 }, task)
    return { state, ids: [...made.ids, created.id] }
  }, { state: empty, ids: [] })

  it('UI-018 safety net: a card that has room to grow stays when another one grows in the same save', () => {
    const { state, ids } = stacked(['RowCount', 'Multicast', 'UnionAll', 'Sort'])
    const was = scene(state).components, after = settleGrownComponents(state, taller(state, [ids[1]!, ids[3]!])), cards = scene(after).components
    expect(was.map(card => [card.x, card.y])).toEqual([[100, 100], [100, 200], [100, 300], [100, 400]])
    for (const index of [0, 2, 3]) expect([cards[index]!.x, cards[index]!.y]).toEqual([was[index]!.x, was[index]!.y])
    for (const [index, card] of cards.entries()) for (const other of cards.slice(index + 1)) expect(meets(card, other)).toBe(false)
  })

  it('UI-018 safety net: a card that stays when only it grows stays when others grow too', () => {
    let seed = 7
    const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 2_147_483_648 * limit) }
    for (let round = 0; round < 60; round++) {
      let state: DataFlowModelState = empty
      for (let index = 0; index < 6; index++) state = addDataFlowComponentFromToolbox(state, 'Sort', { x: 60 + random(700), y: 60 + random(500) }, task).state
      const ids = state.components.map(comp => comp.id).filter(() => random(2) === 0), was = placesOf(state)
      const together = placesOf(settleGrownComponents(state, taller(state, ids)))
      for (const comp of state.components) {
        const alone = ids.includes(comp.id) ? placesOf(settleGrownComponents(state, taller(state, [comp.id]))).get(comp.name) : was.get(comp.name)
        if (String(alone) === String(was.get(comp.name))) expect(together.get(comp.name), `round ${round}, ${comp.name}`).toEqual(alone)
      }
    }
  })

  it('UI-018 safety net: does not tear a connected card out of its flow, and makes the little room it needs', () => {
    // The card is wedged between one above and one below, and nothing else is near.
    const { state, ids } = stacked(['RowCount', 'Multicast', 'UnionAll'])
    const target = addDataFlowComponentFromToolbox(state, 'Sort', { x: 600, y: 200 }, task)
    const wired = addDataFlowPath(target.state, ids[1]!, false, target.created.id, task).state
    const was = placesOf(wired), now = placesOf(settleGrownComponents(wired, taller(wired, [ids[1]!], 1)))
    const [rowCount, multicast, unionAll] = wired.components.map(comp => comp.name)
    for (const name of [rowCount!, multicast!, target.created.name]) expect(now.get(name)).toEqual(was.get(name))
    // 30 more pixels of height.
    expect(now.get(unionAll!)).toEqual([100, 330])
  })

  it('UI-018 safety net: keeps the places of an automatic layout, which would make room by itself', () => {
    const { state, ids } = stacked(['Multicast', 'Sort', 'UnionAll'])
    const automatic = { ...state, layout: { nodes: {}, annotations: [] } }
    const was = placesOf(automatic), after = settleGrownComponents(automatic, taller(automatic, [ids[0]!])), now = placesOf(after)
    expect([...now].slice(1)).toEqual([...was].slice(1))
    expect(Object.values(after.layout.nodes).map(node => node.height)).toEqual(Object.values(after.layout.nodes).map(() => 56))
    expect(Object.keys(after.layout.nodes)).not.toHaveLength(0)
    expect(settleGrownComponents(automatic, taller(automatic, [ids[2]!])).layout).toBe(automatic.layout)
  })

  it('UI-018: a component has its final height once an editor is applied, so the save moves nothing', () => {
    const ids = ['Src', 'Calc', 'Dst', 'Below'].map(name => `${task}\\${name}`)
    const [src, calc, dst, below] = ids as [string, string, string, string]
    const bare = (id: string, kind: SsisDataFlowComponentDto['kind'], role: SsisDataFlowComponentDto['role']): SsisDataFlowComponentDto => ({
      id, refId: id, name: id.slice(task.length + 1), componentClassId: `Microsoft.${kind}`, kind, role, displayLabel: kind, inputs: [], outputs: [], columns: []
    })
    const source = bare(src, 'OleDbSource', 'Source'), order = columnOf(source, 'OrderId'), gross = columnOf(source, 'GrossAmount')
    const output = (id: string, name: string) => `${id}.Outputs[${name}]`
    const detail = (ref: string, name: string) => ({ id: `${ref}.Columns[${name}]`, refId: `${ref}.Columns[${name}]`, lineageId: `${ref}.Columns[${name}]`, name, dataType: 'i4' })
    const calcBare = bare(calc, 'DerivedColumn', 'Transform')
    const errors = ['ErrorCode', 'ErrorColumn'].map(name => detail(output(calc, 'Err'), name))
    const passed = [order, gross].map(col => ({ ...col, componentId: calc, componentName: 'Calc', usageType: 'readOnly' }))
    const calcSaved: SsisDataFlowComponentDto = {
      ...calcBare,
      inputs: [{ id: `${calc}.Inputs[In]`, refId: `${calc}.Inputs[In]`, name: 'In', isErrorOut: false, columnCount: 2 }],
      inputDetails: [{ id: `${calc}.Inputs[In]`, refId: `${calc}.Inputs[In]`, name: 'In', externalMetadataColumns: [], inputColumns: [order, gross].map(col => ({ ...detail(`${calc}.Inputs[In]`, col.name), lineageId: col.lineageId, usageType: 'readOnly' })) }],
      outputDetails: [
        { id: output(calc, 'Out'), refId: output(calc, 'Out'), name: 'Out', isErrorOut: false, outputColumns: [detail(output(calc, 'Out'), 'Net')], externalMetadataColumns: [] },
        { id: output(calc, 'Err'), refId: output(calc, 'Err'), name: 'Err', isErrorOut: true, outputColumns: errors, externalMetadataColumns: [] }
      ],
      columns: [columnOf(calcBare, 'Net'), ...errors.map(col => ({ ...columnOf(calcBare, col.name), lineageId: col.lineageId, isErrorColumn: true })), ...passed]
    }
    const path = (from: string, to: string) => ({
      id: `${from}>${to}`, refId: '', name: '', startId: output(from, 'Out'), endId: `${to}.Inputs[In]`, sourceComponentId: from, sourceOutputId: output(from, 'Out'), sourceOutputName: 'Out', targetComponentId: to,
      targetInputId: `${to}.Inputs[In]`, targetInputName: 'In', isErrorOutput: false, carriedLineageIds: []
    })
    const node = (x: number, y: number, height: number): SsisNodeGeometryDto => ({ x, y, width: 246, height })
    const opened: DataFlowModelState = {
      components: [{ ...source, columns: [order, gross] }, calcSaved, bare(dst, 'OleDbDestination', 'Destination'), bare(below, 'Sort', 'Transform')], paths: [path(src, calc), path(calc, dst)],
      layout: { nodes: { [src]: node(48, 56, 86), [calc]: node(358, 56, 108), [dst]: node(668, 56, 56), [below]: node(358, 208, 56) }, annotations: [] }
    }
    const heightOf = (state: DataFlowModelState) => scene(state).componentById.get(calc)!.height
    // The card is at its full height with 44 px below it.
    expect(heightOf(opened)).toBe(108)

    const config = parseDerivedColumnConfig(calcSaved)
    const applied = replaceDataFlowComponent(opened, applyDerivedColumnConfig(calcSaved, { ...config, entries: [...config.entries, { id: 'new', action: 'add', name: 'Tax', expression: '1', dataType: 'i4', errorRowDisposition: 'FailComponent', truncationRowDisposition: 'FailComponent' }] }))
    const edited = applied.components[1]!
    // What the backend lists: data outputs, error outputs, then inputs.
    expect(edited.columns.map(col => col.name)).toEqual(['Net', 'Tax', 'ErrorCode', 'ErrorColumn', 'OrderId', 'GrossAmount'])
    expect(edited.columns.slice(-2).map(col => [col.originComponentName, col.usageType, col.isRenamed])).toEqual([['Src', 'readOnly', false], ['Src', 'readOnly', false]])
    expect(edited.columns[1]).toMatchObject({ expression: '1', componentId: calc, originComponentId: calc, isErrorColumn: false })
    const places = [...placesOf(applied).values()], stood = [...placesOf(opened).values()]
    // The edited card gives way by itself: up, so that the one below it stays.
    expect(places).toEqual([stood[0], [358, 208 - 44 - heightOf(applied)], stood[2], stood[3]])

    const history = new DataFlowHistory(opened)
    history.pushLogical(applied)
    history.replaceCanonicalModelInPlace({ components: applied.components.map(comp => ({ ...comp, columns: comp.columns.map(col => ({ ...col })) })) })
    expect(heightOf(history.current)).toBe(heightOf(applied))
    expect([...placesOf(history.current).values()]).toEqual(places)
    expect(history.current.layout).toBe(applied.layout)
  })

  it('UI-018: a component that gets many columns from its editor, or from a refresh of its metadata, leaves the others where they are', () => {
    const source = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 0, y: 0 }, task), { state } = addDataFlowComponentFromToolbox(source.state, 'OleDbDestination', { x: 200, y: 150 }, task)
    const [output, errors] = source.created.outputDetails!, was = placesOf(state)
    const outputColumns = Array.from({ length: 14 }, (_, index) => ({ name: `Column number ${index}`, lineageId: `${output!.refId}.Columns[${index}]`, dataType: 'i4' }))
    const applied = replaceDataFlowComponent(state, { ...source.created, outputDetails: [{ ...output!, outputColumns }, errors!] })
    const refreshed = applyPropagationSnapshotToModel(state, { components: taller(state, [source.created.id], 14).components, paths: [], tracesByLineageId: {}, diagnostics: [] })
    for (const after of [applied, refreshed]) {
      const [grown, other] = scene(after).components
      expect(grown!.height).toBeGreaterThan(150)
      expect([other!.x, other!.y]).toEqual(was.get(other!.component.name))
      expect(meets(grown!, other!)).toBe(false)
      expect(after.layout.nodes[grown!.refId]).toMatchObject({ x: grown!.x, y: grown!.y })
    }
  })

  it('UI-018: what a blueprint adds goes round a component that gets taller in the same answer', () => {
    const source = addDataFlowComponentFromToolbox(empty, 'Sort', { x: 0, y: 0 }, task), { state } = addDataFlowComponentFromToolbox(source.state, 'Sort', { x: 0, y: 150 }, task)
    const added = { ...source.created, id: `${task}\\Added`, refId: `${task}\\Added`, name: 'Added' }
    const after = applyPropagationSnapshotToModel(state, { components: [...taller(state, [source.created.id], 8).components, added], paths: [], tracesByLineageId: {}, diagnostics: [] }, { [added.refId]: { x: 0, y: 80, width: 246, height: 56 } })
    const cards = scene(after).components
    expect([cards[1]!.x, cards[1]!.y]).toEqual([0, 150])
    for (const [index, card] of cards.entries()) {
      expect(after.layout.nodes[card.refId]).toMatchObject({ x: card.x, y: card.y })
      for (const other of cards.slice(index + 1)) expect(meets(card, other)).toBe(false)
    }
  })

  /** Cards as another tool saved them, smaller and nearer to each other than they are drawn. */
  const compact = (spots: readonly (readonly [number, number])[]): DataFlowModelState => {
    const components = spots.map((_, index): SsisDataFlowComponentDto => ({
      id: `${task}\\C${index}`, refId: `${task}\\C${index}`, name: `C${index}`, componentClassId: 'Microsoft.Sort', kind: 'Sort', role: 'Transform', displayLabel: 'Sort', inputs: [], outputs: [], columns: []
    }))
    return { components, paths: [], layout: { nodes: Object.fromEntries(spots.map(([x, y], index) => [`${task}\\C${index}`, { x, y, width: 150, height: 42 }])), annotations: [] } }
  }

  it('UI-018 safety net: holds all components where one that is drawn away from its saved place pushes the others', () => {
    const state = compact([[210, 80], [580, 50], [140, 370], [70, 70], [430, 150]]), was = placesOf(state)
    const now = placesOf(settleGrownComponents(state, taller(state, [state.components[0]!.id])))
    for (const { name } of state.components.slice(1)) expect(now.get(name), name).toEqual(was.get(name))
  })

  it('UI-018: a dropped component stays in the free spot it took among cards that were saved too near to each other', () => {
    const state = compact([[460, 460], [20, 480], [80, 490]]), was = placesOf(state)
    const { state: after, created } = addDataFlowComponentFromToolbox(state, 'Sort', { x: 310, y: 470 }, task), card = scene(after).componentById.get(created.id)!
    expect(after.layout.nodes[created.refId]).toMatchObject({ x: card.x, y: card.y })
    for (const { name } of state.components) expect(placesOf(after).get(name), name).toEqual(was.get(name))
  })

  it('UI-018 safety net: a card that has to move stays as near to the one beside it as it was', () => {
    // 64 px beside the card: less than a dropped one keeps, more than the least.
    const state = compact([[358, 200], [48, 100], [358, 300]]), was = placesOf(state)
    const grown = scene(settleGrownComponents(state, taller(state, [state.components[0]!.id]))).components
    expect([grown[0]!.x, grown[0]!.y]).toEqual([358, 300 - 44 - grown[0]!.height])
    for (const card of grown.slice(1)) expect([card.x, card.y]).toEqual(was.get(card.component.name))
  })

  it('UI-018: input columns chosen in an editor show on the card at once', () => {
    const source = addDataFlowComponentFromToolbox(empty, 'OleDbSource', { x: 40, y: 80 }, task), known = columnOf(source.created, 'OrderId')
    const target = addDataFlowComponentFromToolbox({ ...source.state, components: [{ ...source.created, columns: [known, ...source.created.columns] }] }, 'OleDbDestination', { x: 460, y: 80 }, task)
    const [input] = target.created.inputDetails!
    const state = replaceDataFlowComponent(target.state, {
      ...target.created,
      inputDetails: [{ ...input!, inputColumns: [{ name: 'Order', lineageId: known.lineageId, usageType: 'readOnly' }, { name: 'Other', lineageId: `${task}\\Elsewhere.Outputs[Out].Columns[Other]` }] }]
    })
    expect(state.components[1]!.columns.map(col => [col.name, col.formattedType, col.originComponentName, col.originalName])).toEqual([
      ['ErrorCode', 'i4', target.created.name, undefined], ['ErrorColumn', 'i4', target.created.name, undefined], ['Order', 'i4', source.created.name, 'OrderId'], ['Other', 'unknown', 'Elsewhere', undefined]
    ])
  })

  /** A source with these columns, as the backend reads it from the package. */
  const sourceOf = (state: DataFlowModelState, names: readonly string[], x: number, y: number) => {
    const { state: next, created } = addDataFlowComponentFromToolbox(state, 'OleDbSource', { x, y }, task)
    const [output, errors] = created.outputDetails!
    const outputColumns = names.map(name => ({ id: `${output!.refId}.Columns[${name}]`, refId: `${output!.refId}.Columns[${name}]`, lineageId: `${output!.refId}.Columns[${name}]`, name, dataType: 'i4' }))
    return { state: replaceDataFlowComponent(next, { ...created, outputDetails: [{ ...output!, outputColumns }, errors!] }), id: created.id }
  }
  const letters = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot']
  const namesOn = (state: DataFlowModelState, id: string) => state.components.find(comp => comp.id === id)!.columns.map(col => col.name)
  const connect = (state: DataFlowModelState, from: string, to: string, isError = false) => addDataFlowPath(state, from, isError, to, task).state

  it.each(['RowCount', 'Multicast', 'UnionAll', 'Sort'] as const)('UI-018: a %s shows the columns that arrive as soon as it is connected, so the save moves nothing', kind => {
    const source = sourceOf(empty, letters, 100, 100)
    const middle = addDataFlowComponentFromToolbox(source.state, kind, { x: 100, y: 268 }, task)
    const target = addDataFlowComponentFromToolbox(middle.state, 'OleDbDestination', { x: 100, y: 384 }, task)
    const height = (state: DataFlowModelState) => scene(state).componentById.get(middle.created.id)!.height
    const wired = connect(connect(target.state, source.id, middle.created.id), middle.created.id, target.created.id)
    // The backend's rule for a component that declares no columns: what arrives, without the error columns of the source.
    expect(namesOn(wired, middle.created.id)).toEqual(letters)
    expect(wired.components[1]!.columns[0]).toMatchObject({ componentId: middle.created.id, componentName: middle.created.name, originComponentId: source.id, isErrorColumn: false, isRenamed: false })
    expect(height(wired)).toBeGreaterThan(height(target.state))
    // Nothing of this goes into the package.
    expect([...wired.components[1]!.inputDetails!.flatMap(input => input.inputColumns), ...wired.components[1]!.outputDetails!.flatMap(output => output.outputColumns)]).toEqual([])
    const cards = scene(wired).components
    for (const [index, item] of cards.entries()) for (const other of cards.slice(index + 1)) expect(meets(item, other)).toBe(false)

    const history = new DataFlowHistory(wired), was = placesOf(wired)
    history.replaceCanonicalModelInPlace({ components: wired.components.map(comp => ({ ...comp, columns: comp.columns.map(col => ({ ...col })) })) })
    expect(placesOf(history.current)).toEqual(was)
    expect(history.current.layout).toBe(wired.layout)

    const cut = deleteDataFlowSelection(wired, new Set(), new Set([wired.paths[0]!.id]))
    expect(namesOn(cut, middle.created.id)).toEqual([])
    expect(height(cut)).toBe(56)
    expect(namesOn(deleteDataFlowSelection(wired, new Set([source.id]), new Set()), middle.created.id)).toEqual([])
  })

  it('UI-018: passes arriving columns on through further components, but not through one that starts new rows', () => {
    const source = sourceOf(empty, ['Id', 'Name'], 40, 80)
    const made = (['RowCount', 'Multicast', 'Sort', 'RowCount'] as const).reduce<{ readonly state: DataFlowModelState; readonly ids: readonly string[] }>((all, kind, index) => {
      const { state, created } = addDataFlowComponentFromToolbox(all.state, kind, { x: 460 + index * 420, y: 80 }, task)
      return { state, ids: [...all.ids, created.id] }
    }, { state: source.state, ids: [] })
    const [count, multicast, sort, last] = made.ids as [string, string, string, string]
    // Connected from the end, so that each new path reaches all that follow.
    let state = connect(connect(connect(made.state, sort, last), multicast, sort), count, multicast)
    expect(made.ids.map(id => namesOn(state, id))).toEqual([[], [], [], []])
    state = connect(state, source.id, count)
    expect(made.ids.map(id => namesOn(state, id))).toEqual([['Id', 'Name'], ['Id', 'Name'], ['Id', 'Name'], []])

    // An edit upstream reaches them as well.
    const from = state.components[0]!, [output, errors] = from.outputDetails!
    state = replaceDataFlowComponent(state, { ...from, outputDetails: [{ ...output!, outputColumns: output!.outputColumns.slice(1) }, errors!] })
    expect(made.ids.map(id => namesOn(state, id))).toEqual([['Name'], ['Name'], ['Name'], []])
    // An edit that is not about columns leaves them.
    expect(namesOn(replaceDataFlowComponent(state, { ...state.components[2]!, description: 'Copies' }), multicast)).toEqual(['Name'])
  })

  it('UI-018: an error path brings the error columns, and a column changed in place arrives under its new name', () => {
    const source = sourceOf(empty, ['Id'], 40, 80)
    const errors = addDataFlowComponentFromToolbox(source.state, 'RowCount', { x: 40, y: 300 }, task)
    const wired = connect(errors.state, source.id, errors.created.id, true)
    expect(wired.components[1]!.columns.map(col => [col.name, col.isErrorColumn])).toEqual([['ErrorCode', true], ['ErrorColumn', true]])

    const convert = addDataFlowComponentFromToolbox(source.state, 'DerivedColumn', { x: 460, y: 80 }, task)
    const [input] = convert.created.inputDetails!
    const renamed = replaceDataFlowComponent(connect(convert.state, source.id, convert.created.id), {
      ...convert.created, inputDetails: [{ ...input!, inputColumns: [{ name: 'Key', lineageId: source.state.components[0]!.columns[0]!.lineageId, dataType: 'wstr', length: 10, usageType: 'readWrite' }] }]
    })
    const count = addDataFlowComponentFromToolbox(renamed, 'RowCount', { x: 880, y: 80 }, task)
    const after = connect(count.state, convert.created.id, count.created.id).components.at(-1)!.columns
    expect(after.map(col => [col.name, col.originalName, col.formattedType, col.usageType])).toEqual([['Key', 'Id', 'wstr(10)', undefined]])
  })

  it('UI-018: components connected in a circle still get their columns', () => {
    const source = sourceOf(empty, ['Id'], 40, 80)
    const union = addDataFlowComponentFromToolbox(source.state, 'UnionAll', { x: 460, y: 80 }, task), count = addDataFlowComponentFromToolbox(union.state, 'Multicast', { x: 880, y: 80 }, task)
    const state = connect(connect(connect(count.state, union.created.id, count.created.id), count.created.id, union.created.id), source.id, union.created.id)
    expect(namesOn(state, union.created.id)).toEqual(['Id'])

    // The first of the circle is worked out before the one that adds the column.
    const first = addDataFlowComponentFromToolbox(empty, 'Multicast', { x: 40, y: 80 }, task), adds = addDataFlowComponentFromToolbox(first.state, 'DerivedColumn', { x: 460, y: 80 }, task), [output, errors] = adds.created.outputDetails!
    const adding = replaceDataFlowComponent(adds.state, { ...adds.created, outputDetails: [{ ...output!, outputColumns: [{ name: 'Tax', lineageId: `${output!.refId}.Columns[Tax]`, dataType: 'i4' }] }, errors!] })
    const round = connect(connect(adding, first.created.id, adds.created.id), adds.created.id, first.created.id)
    expect(namesOn(round, first.created.id)).toEqual(['Tax'])
    expect(round.paths.map(path => path.carriedLineageIds)).toEqual([[`${output!.refId}.Columns[Tax]`], [`${output!.refId}.Columns[Tax]`]])
  })

  it('UI-018: connecting a component in the busy Data Flow of the issue pushes its neighbors down only, and the save moves nothing', () => {
    // LoadSales.dtsx names its inputs and outputs by numbers, which the designer gets only from its paths.
    const at = (name: string) => `${task}\\${name}`, input = (name: string) => `${at(name)}.Inputs[In]`, output = (name: string) => `${at(name)}.Outputs[Out]`
    const detail = (name: string, lineageId: string) => ({ name, lineageId, dataType: 'i4' })
    const part = (name: string, kind: SsisDataFlowComponentDto['kind'], read: readonly string[], made: readonly string[], through?: string): SsisDataFlowComponentDto => {
      const shown = [...made, ...read].map(column => ({ lineageId: column, name: column, dataType: 'i4', formattedType: 'i4', componentId: at(name), componentName: name, originComponentId: made.includes(column) ? at(name) : at('Src Sales'), originComponentName: made.includes(column) ? name : 'Src Sales', isErrorColumn: false, isRenamed: false, hasBrokenLineage: false }))
      return {
        id: at(name), refId: at(name), name, componentClassId: `Microsoft.${kind}`, kind, role: kind === 'OleDbSource' ? 'Source' : kind === 'OleDbDestination' ? 'Destination' : 'Transform', displayLabel: kind, columns: shown,
        inputs: kind === 'OleDbSource' ? [] : [{ id: input(name), refId: input(name), name: 'In', isErrorOut: false, columnCount: read.length }],
        inputDetails: kind === 'OleDbSource' ? [] : [{ id: input(name), refId: input(name), name: 'In', externalMetadataColumns: [], inputColumns: read.map(column => detail(column, column)) }],
        outputs: kind === 'OleDbDestination' ? [] : [{ id: output(name), refId: output(name), name: 'Out', isErrorOut: false, ...(through ? { synchronousInputId: through } : {}), columnCount: made.length }],
        outputDetails: kind === 'OleDbDestination' ? [] : [{ id: output(name), refId: output(name), name: 'Out', isErrorOut: false, ...(through ? { synchronousInputId: through } : {}), externalMetadataColumns: [], outputColumns: made.map(column => detail(column, column)) }]
      }
    }
    const path = (id: string, from: string, startId: string, to: string, endId: string) => ({
      id, refId: '', name: id, startId, endId, sourceComponentId: at(from), sourceOutputId: output(from), sourceOutputName: 'Out', targetComponentId: at(to), targetInputId: input(to), targetInputName: 'In', isErrorOutput: false, carriedLineageIds: []
    })
    const spots: readonly (readonly [string, number, number, number])[] = [
      ['Src Sales', 48, 56, 86], ['Calc NetAmount', 358, 56, 86], ['Dst FactSales', 668, 56, 86], ['Multicast', 418, 186, 56], ['Sort', 438, -44, 56], ['Aggregate', 378, 286, 56], ['Row Count', 398, 386, 56], ['Union All', 358, -144, 56]
    ]
    const before: DataFlowModelState = {
      components: [
        part('Src Sales', 'OleDbSource', [], ['OrderId', 'GrossAmount']), part('Calc NetAmount', 'DerivedColumn', ['OrderId', 'GrossAmount'], ['NetAmount'], '20'), part('Dst FactSales', 'OleDbDestination', ['OrderId', 'NetAmount'], []),
        part('Multicast', 'Multicast', [], [], input('Multicast')), part('Sort', 'Sort', [], []), part('Aggregate', 'Aggregate', [], []), part('Row Count', 'RowCount', [], []), part('Union All', 'UnionAll', [], [])
      ],
      paths: [path('p1', 'Src Sales', '10', 'Calc NetAmount', '20'), path('p2', 'Calc NetAmount', '21', 'Dst FactSales', '30')],
      layout: { nodes: Object.fromEntries(spots.map(([name, x, y, height]) => [at(name), { x, y, width: 246, height }])), annotations: [] }
    }
    expect([...placesOf(before)]).toEqual(spots.map(([name, x, y]) => [name, [x, y]]))
    const wired = connect(before, at('Calc NetAmount'), at('Sort'))
    expect(namesOn(wired, at('Sort'))).toEqual(['OrderId', 'GrossAmount', 'NetAmount'])
    expect(Object.fromEntries(placesOf(wired))).toEqual({
      'Src Sales': [48, 56], 'Calc NetAmount': [358, 86], 'Dst FactSales': [668, 86], Multicast: [418, 216], Sort: [438, -44], Aggregate: [378, 316], 'Row Count': [398, 416], 'Union All': [358, -144]
    })
    const history = new DataFlowHistory(wired)
    history.replaceCanonicalModelInPlace({ components: wired.components.map(comp => ({ ...comp })) })
    expect(placesOf(history.current)).toEqual(placesOf(wired))

    // Drawn anew, the path to the numbered input names it by its RefId.
    const again = connect(deleteDataFlowSelection(wired, new Set(), new Set(['p1'])), at('Src Sales'), at('Calc NetAmount'))
    expect(namesOn(again, at('Sort'))).toEqual(['OrderId', 'GrossAmount', 'NetAmount'])
  })

  it('UI-018: a card that makes room stays as near to the ones beside it as it was', () => {
    const cards = new Map<string, Rect>([['grown', { x: 0, y: 0, width: 246, height: 86 }], ['beside', { x: -310, y: 100, width: 246, height: 86 }], ['below', { x: 0, y: 100, width: 246, height: 86 }]])
    expect(Object.fromEntries(makeRoomFor(new Set(['grown']), cards, { minX: 56, minY: 36, gapX: 136, gapY: 44 }))).toEqual({ below: { x: 0, y: 30 } })
  })

  it('UI-018: a renamed component keeps its columns matched with what the components after it read', () => {
    const source = sourceOf(empty, ['A', 'B', 'C'], 40, 80), [a, b] = source.state.components[0]!.columns
    const target = addDataFlowComponentFromToolbox(source.state, 'ScriptComponent', { x: 460, y: 80 }, task), [input] = target.created.inputDetails!, [output, errors] = target.created.outputDetails!
    const wired = replaceDataFlowComponent(connect(target.state, source.id, target.created.id), {
      ...target.created,
      inputDetails: [{ ...input!, inputColumns: [a!, b!].map(col => ({ id: `${input!.refId}.Columns[${col.name}]`, refId: `${input!.refId}.Columns[${col.name}]`, name: col.name, lineageId: col.lineageId })) }],
      outputDetails: [{ ...output!, outputColumns: [{ name: 'Sum', lineageId: `${output!.refId}.Columns[Sum]`, properties: [{ name: 'Expression', value: `#{${a!.lineageId}} + #{${b!.lineageId}}` }, { name: 'SourceInputColumnLineageID', value: a!.lineageId }] }] }, errors!]
    })
    const state = renameDataFlowComponent(wired, source.id, 'Orders')
    const upstream = collectUpstreamColumns(state.components, state.paths, target.created.id).map(col => col.lineageId)
    expect(upstream[0]).toContain('\\Orders.')
    const reader = state.components[1]!
    expect(reader.inputDetails![0]!.inputColumns.map(col => col.lineageId)).toEqual(upstream.slice(0, 2))
    expect(reader.outputDetails![0]!.outputColumns[0]!.properties!.map(item => item.value)).toEqual([`#{${upstream[0]}} + #{${upstream[1]}}`, upstream[0]])
    expect(reader.refId).toBe(target.created.refId)
    // Editing it afterwards builds its card from the same ids.
    const edited = replaceDataFlowComponent(state, { ...reader, description: 'Adds' }).components[1]!
    expect(edited.columns.map(col => [col.lineageId, col.originComponentName])).toEqual(reader.columns.map(col => [col.lineageId, col.originComponentName]))
    expect(edited.columns.filter(col => upstream.includes(col.lineageId))).toHaveLength(2)

    // The condition of a Conditional Split is a property of the output itself.
    const split = addDataFlowComponentFromToolbox(source.state, 'ConditionalSplit', { x: 460, y: 80 }, task), [large, ...rest] = split.created.outputDetails!
    const conditioned = replaceDataFlowComponent(connect(split.state, source.id, split.created.id), {
      ...split.created, outputDetails: [{ ...large!, properties: [{ name: 'Expression', value: `#{${a!.lineageId}} > 1` }, { name: 'FriendlyExpression', value: 'A > 1' }] }, ...rest]
    })
    expect(toComponentEdits(renameDataFlowComponent(conditioned, source.id, 'Orders').components)[1]!.outputDetails![0]!.properties!.map(item => item.value)).toEqual([`#{${upstream[0]}} > 1`, 'A > 1'])
  })

  it('UI-018: renaming a component leaves one alone whose name starts with the same name and a dot', () => {
    const load = sourceOf(empty, ['A'], 40, 80), second = sourceOf(load.state, ['B'], 460, 80)
    const named = renameDataFlowComponent(renameDataFlowComponent(second.state, load.id, 'Load'), second.id, 'Load.v2')
    const count = addDataFlowComponentFromToolbox(named, 'RowCount', { x: 460, y: 280 }, task)
    const drawn = connect(count.state, second.id, count.created.id), sibling = drawn.components[1]!, lineageId = sibling.columns[0]!.lineageId
    const before: DataFlowModelState = { ...drawn, diagnostics: [{ code: 'W1', severity: 'warning', message: 'Warn', componentId: second.id, lineageId }] }
    const after = renameDataFlowComponent(before, load.id, 'Extract')
    expect(sibling.refId).toBe(`${task}\\Load.v2`)
    expect(after.components.map(comp => comp.refId)).toEqual([`${task}\\Extract`, sibling.refId, count.created.refId])
    expect(after.components.slice(1)).toEqual(before.components.slice(1))
    expect(after.paths).toEqual(before.paths)
    expect(after.diagnostics).toEqual(before.diagnostics)
    expect(after.layout.nodes[sibling.refId]).toEqual(before.layout.nodes[sibling.refId])
    expect(renameDataFlowComponent(after, second.id, 'Extract.v2').components.map(comp => comp.refId).slice(0, 2)).toEqual([`${task}\\Extract`, `${task}\\Extract.v2`])
  })

  it('UI-018: a path after a component that an error output feeds carries the error columns that arrive there', () => {
    const source = sourceOf(empty, ['A'], 40, 80), count = addDataFlowComponentFromToolbox(source.state, 'RowCount', { x: 460, y: 80 }, task)
    const sort = addDataFlowComponentFromToolbox(count.state, 'Sort', { x: 880, y: 80 }, task)
    const { state, created } = addDataFlowPath(connect(sort.state, source.id, count.created.id, true), count.created.id, false, sort.created.id, task)
    expect(namesOn(state, sort.created.id)).toEqual(['ErrorCode', 'ErrorColumn'])
    expect(created!.carriedLineageIds).toEqual(state.components[2]!.columns.map(col => col.lineageId))
  })

  it('UI-018: paths carry what the cards show, in whatever order they are drawn, and after each later edit', () => {
    const source = sourceOf(empty, letters, 40, 80)
    const derived = addDataFlowComponentFromToolbox(source.state, 'DerivedColumn', { x: 460, y: 80 }, task), [output, errors] = derived.created.outputDetails!
    const adding = replaceDataFlowComponent(derived.state, { ...derived.created, outputDetails: [{ ...output!, outputColumns: [{ name: 'Tax', lineageId: `${output!.refId}.Columns[Tax]`, dataType: 'i4' }] }, errors!] })
    const count = addDataFlowComponentFromToolbox(adding, 'RowCount', { x: 880, y: 80 }, task), sort = addDataFlowComponentFromToolbox(count.state, 'Sort', { x: 1300, y: 80 }, task)
    const steps: readonly (readonly [string, string])[] = [[count.created.id, sort.created.id], [derived.created.id, count.created.id], [source.id, derived.created.id]]
    const carriedFrom = (state: DataFlowModelState, id: string) => state.paths.find(path => path.sourceComponentId === id)!.carriedLineageIds
    const idsOn = (state: DataFlowModelState, id: string) => state.components.find(comp => comp.id === id)!.columns.map(col => col.lineageId)
    for (const order of [steps, [...steps].reverse()]) {
      const wired = order.reduce<DataFlowModelState>((state, [from, to]) => connect(state, from, to), sort.state)
      expect(carriedFrom(wired, source.id)).toHaveLength(6)
      // The error columns of the Derived Column do not leave by this path.
      for (const id of [derived.created.id, count.created.id]) expect(carriedFrom(wired, id)).toHaveLength(7)
      expect(carriedFrom(wired, derived.created.id)).toEqual(idsOn(wired, count.created.id))
      expect(carriedFrom(wired, count.created.id)).toEqual(idsOn(wired, sort.created.id))

      const cut = deleteDataFlowSelection(wired, new Set([source.id]), new Set())
      for (const id of [derived.created.id, count.created.id]) expect(carriedFrom(cut, id)).toEqual([`${output!.refId}.Columns[Tax]`])
    }
    // A path whose columns an edit does not change stays the one the save answered with.
    const wired = steps.reduce<DataFlowModelState>((state, [from, to]) => connect(state, from, to), sort.state)
    const answered = { ...wired, paths: wired.paths.map(path => ({ ...path, carriedLineageIds: ['as saved'] })) }
    expect(replaceDataFlowComponent(answered, { ...answered.components[1]!, description: 'Adds tax' }).paths).toBe(answered.paths)
  })

  it('UI-018: a card that moved to make room has no empty space once its columns are gone', () => {
    const source = sourceOf(empty, letters, 600, 200)
    const middle = addDataFlowComponentFromToolbox(source.state, 'Sort', { x: 100, y: 200 }, task)
    const below = addDataFlowComponentFromToolbox(middle.state, 'RowCount', { x: 100, y: 300 }, task)
    const cardOf = (state: DataFlowModelState) => scene(state).componentById.get(middle.created.id)!
    const wired = connect(below.state, source.id, middle.created.id)
    expect(cardOf(wired).height).toBeGreaterThan(86)
    expect(cardOf(wired).y).toBeLessThan(200)
    const { y } = cardOf(wired)
    for (const cut of [deleteDataFlowSelection(wired, new Set([source.id]), new Set()), deleteDataFlowSelection(wired, new Set(), new Set([wired.paths[0]!.id]))]) {
      expect([cardOf(cut).x, cardOf(cut).y, cardOf(cut).height]).toEqual([100, y, 56])
    }
    // A height that was saved before is kept, also under a RefId in other letter case.
    const node = below.state.layout.nodes[middle.created.refId]!
    const withNode = (saved: SsisNodeGeometryDto) => {
      const { [middle.created.refId]: _middle, ...others } = below.state.layout.nodes
      return connect({ ...below.state, layout: { ...below.state.layout, nodes: { ...others, [middle.created.refId.toUpperCase()]: saved } } }, source.id, middle.created.id).layout.nodes[middle.created.refId]
    }
    expect(withNode({ ...node, height: 70 })).toMatchObject({ height: 70 })
  })
})
