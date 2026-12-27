// Turns the drawing into places on one plane, as scene.ts of the canvas proof does. It is not that file because nodes here
// have several inputs and outputs, wires for values cross the edges of containers, and every wire looks for a way of its own.
import { SpatialIndex, union, type Rect } from '../../../src/renderer/src/plans/geometry.ts'
import type { Point } from '../canvas/scene.ts'
import type { GraphWire } from '../canvas/model.ts'
import { chainOf } from './write.ts'
import { headHeight, inputsOf, isPure, outputName, outputsOf, rowHeight, startsHere, type Drawing, type FunctionNode, type ValueWire } from './model.ts'

export type { Point }
export interface SceneNode extends Rect { readonly node: FunctionNode; readonly depth: number }
export type Wire = GraphWire | ValueWire
export const isValue = (wire: Wire): wire is ValueWire => 'input' in wire
export interface SceneWire extends Rect {
  readonly wire: Wire
  readonly points: readonly Point[]
  /** The type of the value that it carries. */
  readonly type?: string | undefined
  /** The container whose picture it belongs to, and none if it crosses an edge. */
  readonly within?: string
  /** Full size: the other end is outside. Its name stands there instead. */
  readonly outside?: { readonly name: string; readonly at: Point }
}
/** The way from the edge of an If to what runs first in it. Nobody draws it, so it is no wire. */
export interface Start extends Rect { readonly id: string; readonly points: readonly Point[] }
export interface Scene {
  /** The container that is shown full size, or none for the whole Function. */
  readonly root?: string
  readonly nodes: readonly SceneNode[]
  readonly wires: readonly SceneWire[]
  readonly starts: readonly Start[]
  readonly byId: ReadonlyMap<string, SceneNode>
  readonly bounds: Rect
  readonly index: SpatialIndex<SceneNode>
}

/** Where a wire starts or ends. Without `value` it is a white one. */
export interface Pin extends Point { readonly side: 'in' | 'out'; readonly value?: { readonly name: string; readonly label: string; readonly type?: string | undefined; readonly rounded?: string | undefined } }
const headMiddle = headHeight / 2
/** All pins of a node. The inputs for values come first, then what it gives, each on a line of its own. */
export function pinsOf(index: Drawing, { node, x, y, width }: SceneNode): Pin[] {
  const inputs = inputsOf(index.graph, node), first = node.kind === 'container' ? 8 : 4 + rowHeight / 2, line = (at: number) => y + headHeight + first + at * rowHeight
  return [
    ...isPure(node) || startsHere(node) ? [] : [{ side: 'in' as const, x, y: y + headMiddle }],
    ...isPure(node) ? [] : [{ side: 'out' as const, x: x + width, y: y + headMiddle }],
    ...inputs.map((value, at) => ({ side: 'in' as const, x, y: line(at), value })),
    ...outputsOf(index.graph, node).map((value, at) => ({ side: 'out' as const, x: x + width, y: line(inputs.length + at), value: { ...value, label: outputName(index, node, value.name) } }))
  ]
}

// --- The way of a wire ---

const stubLength = 72, beside = 12, step = 8, turnCost = 24
type Line = readonly [Point, Point]
const linesOf = (points: readonly Point[]): Line[] => points.slice(1).map((point, at) => [points[at]!, point])
const span = ([a, b]: Line) => ({ x1: Math.min(a.x, b.x), x2: Math.max(a.x, b.x), y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y), level: a.y === b.y })
const hits = (line: Line, box: Rect) => { const { x1, x2, y1, y2 } = span(line); return x1 < box.x + box.width + 3 && x2 > box.x - 3 && y1 < box.y + box.height + 3 && y2 > box.y - 3 }
/** 1 if two lines cross, and more if they run over each other, because then nobody can tell them apart. */
function meets(a: Line, b: Line): number {
  const one = span(a), two = span(b)
  if (one.level !== two.level) { const [h, v] = one.level ? [one, two] : [two, one]; return h.x1 < v.x1 && v.x1 < h.x2 && v.y1 < h.y1 && h.y1 < v.y2 ? 1 : 0 }
  const apart = one.level ? Math.abs(one.y1 - two.y1) : Math.abs(one.x1 - two.x1), shared = one.level ? Math.min(one.x2, two.x2) - Math.max(one.x1, two.x1) : Math.min(one.y2, two.y2) - Math.max(one.y1, two.y1)
  return apart < step - 2 && shared > 0 ? 6 : 0
}
/** The best of the simple ways from a right side to a left side: past the nodes in between, with few corners, and clear of the wires that are there already. */
export function wayFor(from: Point, to: Point, boxes: readonly Rect[], others: readonly Line[]): Point[] {
  const ways: Point[][] = []
  if (from.y === to.y && to.x > from.x) ways.push([from, to])
  const out = Array.from({ length: 6 }, (_, at) => from.x + beside + at * step), into = Array.from({ length: 5 }, (_, at) => to.x - beside - 4 - at * step)
  for (const x of [...out, ...into]) if (x >= from.x + beside && x <= to.x - beside) ways.push([from, { x, y: from.y }, { x, y: to.y }, to])
  const levels = boxes.flatMap(box => [0, 1, 2].flatMap(at => [box.y - beside - at * step, box.y + box.height + beside + at * step]))
  for (const y of levels) for (const x1 of out) for (const x2 of into) ways.push([from, { x: x1, y: from.y }, { x: x1, y }, { x: x2, y }, { x: x2, y: to.y }, to])
  if (!ways.length) ways.push([from, { x: from.x + beside, y: from.y }, { x: from.x + beside, y: (from.y + to.y) / 2 }, { x: to.x - beside, y: (from.y + to.y) / 2 }, { x: to.x - beside, y: to.y }, to])
  let best = ways[0]!, least = Infinity
  for (const way of ways) { const cost = costOf(way, boxes, others, least); if (cost < least) { best = way; least = cost } }
  return best
}
/** How bad a way is. It stops counting once that is `most` or more. */
function costOf(way: readonly Point[], boxes: readonly Rect[], others: readonly Line[], most = Infinity): number {
  const lines = linesOf(way)
  let cost = lines.reduce((sum, [a, b]) => sum + Math.abs(a.x - b.x) + Math.abs(a.y - b.y), 0) + way.length * turnCost
  if (cost >= most) return cost
  for (const line of lines) { for (const box of boxes) if (hits(line, box)) cost += 1000; for (const other of others) cost += 80 * meets(line, other) }
  return cost
}

export function sceneOf(index: Drawing, root?: string): Scene {
  const nodes: SceneNode[] = [], byId = new Map<string, SceneNode>()
  const add = (id: string | undefined, x: number, y: number, depth: number) => {
    for (const node of index.children(id)) {
      const placed: SceneNode = { node, depth, x: x + node.x, y: y + node.y, width: node.width, height: node.height }
      nodes.push(placed); byId.set(node.id, placed)
      if (node.kind === 'container') add(node.id, placed.x, placed.y, depth + 1)
    }
  }
  add(root, 0, 0, 0)
  const all = union(nodes)
  interface Way { readonly wire: Wire; readonly from?: SceneNode | undefined; readonly to?: SceneNode | undefined; readonly a: Point; readonly b: Point; readonly type?: string | undefined; readonly boxes: readonly Rect[]; points: readonly Point[] }
  // White wires first, because they are the shortest and stay straight. Then short wires for values before long ones.
  const far = (wire: ValueWire) => { const a = byId.get(wire.from), b = byId.get(wire.to); return a && b ? Math.abs(a.x - b.x) + Math.abs(a.y - b.y) : 0 }
  const ways = [...index.graph.wires, ...index.graph.values.toSorted((a, b) => far(a) - far(b) || (a.id < b.id ? -1 : 1))].flatMap((wire): Way[] => {
    const from = byId.get(wire.from), to = byId.get(wire.to), value = isValue(wire)
    if (!from && !to) return []
    const start = from && pinsOf(index, from).find(pin => pin.side === 'out' && (value ? pin.value?.name === wire.port : !pin.value)), end = to && pinsOf(index, to).find(pin => pin.side === 'in' && (value ? pin.value?.name === wire.input : !pin.value))
    // A wire whose column is gone has no place to start. The Function says what is wrong.
    if ((from && !start) || (to && !end)) return []
    const a: Point = start ?? { x: all.x - stubLength, y: end!.y }, b: Point = end ?? { x: all.x + all.width + stubLength, y: start!.y }
    const around = new Set([wire.from, wire.to].flatMap(id => index.path(id).map(node => node.id)))
    // The two nodes themselves are in the way too, except where the wire touches them.
    const others = nodes.filter(item => !around.has(item.node.id) && item !== from && item !== to), ends = [from, to].filter(item => item !== undefined).map(item => ({ x: item.x + 4, y: item.y, width: item.width - 8, height: item.height }))
    const type = start?.value?.type ?? (value ? outputsOf(index.graph, index.byId.get(wire.from)!).find(output => output.name === wire.port)?.type : undefined)
    return [{ wire, from, to, a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, type, boxes: [...others, ...ends], points: [] }]
  })
  // The first wires do not know the later ones, so each one looks again, until none finds a better way.
  for (let round = 0, better = true; better && round < 4; round++) {
    better = false
    for (const way of ways) {
      const others = ways.flatMap(other => other === way ? [] : linesOf(other.points)), points = wayFor(way.a, way.b, way.boxes, others)
      if (way.points.length && costOf(points, way.boxes, others) >= costOf(way.points, way.boxes, others)) continue
      way.points = points; better = true
    }
  }
  const wires = ways.map(({ wire, from, to, points, type }): SceneWire => {
    const parent = index.byId.get(wire.from)!.parent
    return {
      wire, points, type, ...union(points.map(point => ({ ...point, width: 0, height: 0 }))),
      ...parent !== undefined && parent === index.byId.get(wire.to)!.parent && { within: parent },
      ...(!from || !to) && { outside: { name: index.byId.get(from ? wire.to : wire.from)!.name, at: from ? points.at(-1)! : points[0]! } }
    }
  })
  const starts = nodes.flatMap(({ node, x }): Start[] => {
    if (node.what !== 'if') return []
    const first = byId.get(chainOf(index, node.id).chain[0]?.id ?? ''), points = first && [{ x, y: first.y + headMiddle }, { x: first.x, y: first.y + headMiddle }]
    return points ? [{ id: node.id, points, ...union(points.map(point => ({ ...point, width: 0, height: 0 }))) }] : []
  })
  return { ...root !== undefined && { root }, nodes, wires, starts, byId, bounds: union([...nodes, ...wires]), index: new SpatialIndex(nodes) }
}
