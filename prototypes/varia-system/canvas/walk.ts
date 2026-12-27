// Where the keys lead: along the wires, to what stands above or below, and in and out of containers. Only data, so a check
// can ask whether every step can be reached.
import type { GraphIndex, GraphNode } from './model.ts'
import type { Scene, SceneWire } from './scene.ts'

export type Way = 'right' | 'left' | 'up' | 'down' | 'in' | 'out' | 'next' | 'previous' | 'wire right' | 'wire left'
/** A step or container, or one of its wires. */
export interface Stand { readonly node: string; readonly wire?: string }

const middle = (node: GraphNode) => ({ x: node.x + node.width / 2, y: node.y + node.height / 2 })
/** Line by line, as one reads. */
export const inOrder = (nodes: readonly GraphNode[]): GraphNode[] => nodes.toSorted((a, b) => a.y - b.y || a.x - b.x)

/** The wires that leave a node on the right, or come in on the left, from top to bottom. */
function wiresAt(scene: Scene, node: string, side: 'right' | 'left'): SceneWire[] {
  const height = ({ points }: SceneWire) => side === 'right' ? points.at(-1)! : points[0]!
  return scene.wires.filter(({ wire }) => (side === 'right' ? wire.from : wire.to) === node).sort((a, b) => height(a).y - height(b).y || height(a).x - height(b).x)
}

/** Where no wire goes on: the next one in the same line. */
function besideIt(index: GraphIndex, at: GraphNode, side: 'right' | 'left'): GraphNode | undefined {
  const line = index.children(at.parent).filter(node => node !== at && node.y < at.y + at.height && at.y < node.y + node.height && (side === 'right' ? node.x >= at.x + at.width : node.x + node.width <= at.x))
  return line.length ? line.reduce((a, b) => Math.abs(b.x - at.x) < Math.abs(a.x - at.x) ? b : a) : undefined
}

/** The next place, or nothing if there is none in that direction. */
export function walk(index: GraphIndex, scene: Scene, stand: Stand | undefined, way: Way): Stand | undefined {
  const at = stand && scene.byId.has(stand.node) ? index.byId.get(stand.node) : undefined
  if (!at) { const first = inOrder(index.children(scene.root))[0]; return first && { node: first.id } }
  const to = (id: string | undefined) => id !== undefined && scene.byId.has(id) ? { node: id } : undefined
  if (stand!.wire !== undefined) {
    const { wire } = scene.wires.find(item => item.wire.id === stand!.wire) ?? {}
    if (wire && (way === 'right' || way === 'left')) return to(way === 'right' ? wire.to : wire.from)
    if (wire && (way === 'up' || way === 'down')) {
      const beside = wiresAt(scene, at.id, wire.from === at.id ? 'right' : 'left'), next = beside[beside.findIndex(item => item.wire.id === wire.id) + (way === 'down' ? 1 : -1)]
      return next && { node: at.id, wire: next.wire.id }
    }
  }
  switch (way) {
    case 'right': return to(wiresAt(scene, at.id, 'right').find(({ wire }) => scene.byId.has(wire.to))?.wire.to ?? besideIt(index, at, 'right')?.id)
    case 'left': return to(wiresAt(scene, at.id, 'left').find(({ wire }) => scene.byId.has(wire.from))?.wire.from ?? besideIt(index, at, 'left')?.id)
    case 'wire right': case 'wire left': { const first = wiresAt(scene, at.id, way === 'wire right' ? 'right' : 'left')[0]; return first && { node: at.id, wire: first.wire.id } }
    case 'in': return to(inOrder(index.children(at.id))[0]?.id)
    case 'out': return to(at.parent)
    case 'next': case 'previous': { const all = inOrder(index.children(at.parent)), place = all.indexOf(at) + (way === 'next' ? 1 : -1); return to(all[(place + all.length) % all.length]!.id) }
    case 'up': case 'down': {
      const from = middle(at), far = (node: GraphNode) => { const { x, y } = middle(node); return Math.abs(y - from.y) * 2 + Math.abs(x - from.x) }
      const there = index.children(at.parent).filter(node => way === 'down' ? node.y >= at.y + at.height : node.y + node.height <= at.y)
      return there.length ? to(there.reduce((a, b) => far(b) < far(a) ? b : a).id) : undefined
    }
  }
}
