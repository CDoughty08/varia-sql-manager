// Where things stand after a change. Only what has to move moves: a container fits itself to what is in it, and pushes a
// neighbour that it would cover to the right or down. Nothing is tidied up beyond that.
import type { Rect } from '../../../src/renderer/src/plans/geometry.ts'
import { sizes } from './make-graph.ts'
import { GraphIndex, type Graph, type GraphNode } from './model.ts'

export interface Place { readonly x: number; readonly y: number }
/** Places are multiples of this. */
export const grid = 4
export const snap = (value: number): number => Math.round(value / grid) * grid + 0
/** The least room that a dropped step gets on each side. */
const apart = 16
const top = sizes.header + sizes.pad
export const smallest = { width: sizes.width + 2 * sizes.pad, height: top + sizes.height + sizes.pad } as const

const right = (item: Rect) => item.x + item.width, bottom = (item: Rect) => item.y + item.height
const covers = (a: Rect, b: Rect, room = 0) => a.x < right(b) + room && b.x < right(a) + room && a.y < bottom(b) + room && b.y < bottom(a) + room

/** How far the items have to move together so that they cover none of the others: the shortest way there is. */
export function freeShift(items: readonly Rect[], others: readonly Rect[]): Place {
  if (!items.some(item => others.some(other => covers(item, other, apart)))) return { x: 0, y: 0 }
  // With many items every pair would take too long, so then they move as one block.
  const block = { x: Math.min(...items.map(item => item.x)), y: Math.min(...items.map(item => item.y)), width: 0, height: 0 }
  block.width = Math.max(...items.map(right)) - block.x; block.height = Math.max(...items.map(bottom)) - block.y
  const parts = items.length > 4 ? [block] : items
  const near = (values: number[]) => [...new Set([0, ...values])].sort((a, b) => Math.abs(a) - Math.abs(b))
  const across = near(parts.flatMap(item => others.flatMap(other => [right(other) + apart - item.x, other.x - apart - right(item)])))
  const down = near(parts.flatMap(item => others.flatMap(other => [bottom(other) + apart - item.y, other.y - apart - bottom(item)])))
  let best = { x: 0, y: 0 }, least = Infinity
  for (const x of across) {
    if (Math.abs(x) >= least) break
    for (const y of down) {
      const far = Math.hypot(x, y)
      if (far >= least) break
      if (!parts.some(item => others.some(other => covers({ ...item, x: item.x + x, y: item.y + y }, other, apart)))) { best = { x, y }; least = far }
    }
  }
  return best
}

/** The items as they are, or with those moved that cover one before them. */
export function apartFrom<T extends Rect>(items: readonly T[]): readonly T[] {
  const placed: T[] = []
  for (const item of items) {
    const shift = placed.some(other => covers(item, other)) ? freeShift([item], placed) : { x: 0, y: 0 }
    placed.push({ ...item, x: item.x + shift.x, y: item.y + shift.y })
  }
  return placed
}

/** Where a step goes that comes in by the keyboard: behind the last one, or below if the container is not wide enough. */
export function nextPlace(index: GraphIndex, parent: string | undefined, size: { readonly width: number; readonly height: number }): Place {
  const inside = index.children(parent), box = parent === undefined ? undefined : index.byId.get(parent)
  if (!inside.length) return box ? { x: sizes.pad, y: top } : { x: 0, y: 0 }
  const last = inside.reduce((a, b) => b.y > a.y || (b.y === a.y && b.x > a.x) ? b : a), x = right(last) + sizes.gapX
  if (box && x + size.width + sizes.pad <= box.width) return { x, y: last.y }
  return { x: Math.min(...inside.map(node => node.x)), y: Math.max(...inside.map(bottom)) + sizes.gapY }
}

/** Fits the containers whose content changed, and those around them. */
export function settle(graph: Graph, touched: Iterable<string | undefined>): Graph {
  const index = new GraphIndex(graph), places = new Map<string, Rect>(), depth = (id: string) => index.depth(id)
  const at = (node: GraphNode): Rect => places.get(node.id) ?? node
  const put = (node: GraphNode, change: Partial<Rect>) => { const { x, y, width, height } = at(node); places.set(node.id, { x, y, width, height, ...change }) }
  const open = new Set<string>()
  for (const id of touched) if (id !== undefined && index.byId.has(id)) open.add(id)
  while (open.size) {
    // The innermost first, because its new size counts for the one around it.
    const id = [...open].reduce((a, b) => depth(b) > depth(a) ? b : a), box = index.byId.get(id)!, inside = index.children(id)
    open.delete(id)
    const left = Math.min(sizes.pad, ...inside.map(node => at(node).x)), high = Math.min(top, ...inside.map(node => at(node).y))
    // Something was put before the first step, so all of them make room for it.
    if (left < sizes.pad || high < top) for (const node of inside) put(node, { x: at(node).x + sizes.pad - left, y: at(node).y + top - high })
    const before = at(box)
    const width = Math.max(smallest.width, ...inside.map(node => right(at(node)) + sizes.pad)), height = Math.max(smallest.height, ...inside.map(node => bottom(at(node)) + sizes.pad))
    if (width === before.width && height === before.height) continue
    put(box, { width, height })
    push(box, before, index.children(box.parent), at, put)
    if (box.parent !== undefined) open.add(box.parent)
  }
  if (!places.size) return graph
  return { ...graph, nodes: graph.nodes.map(node => {
    const place = places.get(node.id)
    return place && (place.x !== node.x || place.y !== node.y || place.width !== node.width || place.height !== node.height) ? { ...node, x: place.x, y: place.y, width: place.width, height: place.height } : node
  }) }
}

/**
 * Moves the neighbours of a container that grew out of its way, and theirs out of their way. The room between two stays, up
 * to the usual gap. Each neighbour gets its place once, from the top left to the bottom right, and only moves right or down.
 * So this always ends.
 */
function push(grown: GraphNode, before: Rect, siblings: readonly GraphNode[], at: (node: GraphNode) => Rect, put: (node: GraphNode, change: Partial<Rect>) => void): void {
  const done: { readonly was: Rect; readonly now: Rect }[] = [{ was: before, now: at(grown) }]
  const others = siblings.filter(node => node !== grown).sort((a, b) => at(a).x + at(a).y - at(b).x - at(b).y)
  for (const node of others) {
    const was = at(node)
    let now = was
    for (let next = done.find(item => wayFor(item, was, now)); next; next = done.find(item => wayFor(item, was, now))) now = { ...now, ...wayFor(next, was, now) }
    if (now !== was) put(node, { x: now.x, y: now.y })
    done.push({ was, now })
  }
}
/** Where a neighbour goes that is in the way of one that has its place, or nothing if it is not. */
function wayFor(placed: { readonly was: Rect; readonly now: Rect }, was: Rect, now: Rect): Partial<Rect> | undefined {
  const beside = was.x >= right(placed.was), below = was.y >= bottom(placed.was)
  const x = right(placed.now) + (beside ? Math.min(was.x - right(placed.was), sizes.gapX) : sizes.gapX), y = bottom(placed.now) + (below ? Math.min(was.y - bottom(placed.was), sizes.gapY) : sizes.gapY)
  const goRight = beside && x > now.x && placed.now.y < bottom(now) && now.y < bottom(placed.now), goDown = below && y > now.y && placed.now.x < right(now) && now.x < right(placed.now)
  if (!goRight && !goDown && !covers(placed.now, now)) return undefined
  return goRight && (!goDown || x - now.x <= y - now.y) ? { x } : { y }
}
