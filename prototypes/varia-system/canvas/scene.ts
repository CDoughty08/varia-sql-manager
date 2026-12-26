// Turns the graph, or one Data Flow of it, into places on one plane. In place and full size both come from here, so they
// cannot differ in what they show.
import { SpatialIndex, union, type Rect } from '../../../src/renderer/src/plans/geometry.ts'
import type { GraphIndex, GraphNode, GraphWire } from './model.ts'

export interface Point { readonly x: number; readonly y: number }
export interface SceneNode extends Rect { readonly node: GraphNode; readonly depth: number }
export interface SceneWire extends Rect {
  readonly wire: GraphWire
  readonly points: readonly Point[]
  /** The container whose picture it belongs to, and none if it crosses an edge. */
  readonly within?: string
  /** Full size: the other end is outside. Its name stands there instead. */
  readonly outside?: { readonly name: string; readonly at: Point }
}
export interface Scene {
  /** The Data Flow that is shown full size, or none for the whole graph. */
  readonly root?: string
  readonly nodes: readonly SceneNode[]
  readonly wires: readonly SceneWire[]
  readonly byId: ReadonlyMap<string, SceneNode>
  readonly bounds: Rect
  readonly index: SpatialIndex<SceneNode>
}

const lead = 20, stubLength = 72

/** From the right side of one box to the left side of another. A wire that cannot go straight runs in the gaps between the lines. */
export function route(from: Rect, to: Rect): Point[] {
  const x1 = from.x + from.width, y1 = from.y + Math.min(from.height / 2, 60), x2 = to.x, y2 = to.y + Math.min(to.height / 2, 60)
  if (x2 >= x1 + lead) {
    // Beside each other: turn right before the target, where the gap is.
    if (Math.abs(y1 - y2) < 1) return x2 - x1 <= lead * 4 ? [{ x: x1, y: y1 }, { x: x2, y: y1 }] : under(x1, y1, x2, y2, Math.max(from.y + from.height, to.y + to.height) + 12)
    return [{ x: x1, y: y1 }, { x: x2 - lead, y: y1 }, { x: x2 - lead, y: y2 }, { x: x2, y: y2 }]
  }
  return under(x1, y1, x2, y2, to.y > from.y ? to.y - 12 : Math.max(from.y + from.height, to.y + to.height) + 12)
}
const under = (x1: number, y1: number, x2: number, y2: number, y: number): Point[] => [{ x: x1, y: y1 }, { x: x1 + lead, y: y1 }, { x: x1 + lead, y }, { x: x2 - lead, y }, { x: x2 - lead, y: y2 }, { x: x2, y: y2 }]

export function sceneOf(index: GraphIndex, root?: string): Scene {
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
  const wires = index.graph.wires.flatMap((wire): SceneWire[] => {
    const from = byId.get(wire.from), to = byId.get(wire.to)
    if (!from && !to) return []
    const end = from ?? to!
    // Beside all steps, so that the name of the other end never covers one.
    const outside: Rect = { x: from ? all.x + all.width + stubLength : all.x - stubLength, y: end.y, width: 0, height: end.height }
    const points = route(from ?? outside, to ?? outside)
    const parent = index.byId.get(wire.from)!.parent
    return [{
      wire, points, ...union(points.map(point => ({ ...point, width: 0, height: 0 }))),
      ...parent !== undefined && parent === index.byId.get(wire.to)!.parent && { within: parent },
      ...(!from || !to) && { outside: { name: index.byId.get(from ? wire.to : wire.from)!.name, at: from ? points.at(-1)! : points[0]! } }
    }]
  })
  return { ...root !== undefined && { root }, nodes, wires, byId, bounds: union([...nodes, ...wires]), index: new SpatialIndex(nodes) }
}
