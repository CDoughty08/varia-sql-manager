// Where a dropped card lands on an SSIS canvas: the nearest spot clear of the cards already there, so that the scenes'
// separation pass, which would move whichever card is lower or further right, has nothing to separate.
import { union, type Rect } from '../../plans/geometry.ts'

export interface CardSpacing {
  /** Closer than this, the separation pass moves cards apart. */
  readonly minX: number
  readonly minY: number
  /** How far apart it, and a dropped card that has to give way, then puts them. */
  readonly gapX: number
  readonly gapY: number
}

/** The width to height of a usual canvas, which an automatic block of cards takes about the shape of. */
export const NORMAL_VIEW_SHAPE = 1.6

interface Offset { readonly x: number; readonly y: number }

/** More card pairs than this are judged by the dropped cards' common rectangle, which keeps a large drop quick. */
const MAX_ZONES = 2_000
/** How far the first look for a free spot goes; it doubles until a spot is found. */
const NEARBY = 512

/** How close two cards are, judged along the axis they are stacked on. */
export function cardsTooClose(a: Rect, b: Rect, spacing: CardSpacing): { readonly vertically: boolean; readonly horizontally: boolean } {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return { vertically: overlapX > 0 && overlapY > -spacing.minY, horizontally: overlapY > 0 && overlapX > -spacing.minX }
}

/**
 * The shortest move that takes the dropped cards, as one group, clear of `placed`; zero when they already are. Down and
 * right win a tie. `inner` is the top left corner of the container they are in: they are not moved out past it. A card that
 * makes room (`asNear`) may stay as near to the others as it is, where a dropped one keeps the full gap to all.
 */
export function nearestFreeOffset(dropped: readonly Rect[], placed: readonly Rect[], spacing: CardSpacing, inner?: Offset, asNear = false): Offset {
  const stay: Offset = { x: 0, y: 0 }
  const blocked = dropped.some(card => placed.some(other => {
    const close = cardsTooClose(card, other, spacing)
    return close.vertically || close.horizontally
  }))
  if (!blocked) return stay
  const group = union(dropped)
  const cards = dropped.length * placed.length > MAX_ZONES ? [group] : dropped
  const minX = inner ? Math.min(0, inner.x - group.x) : -Infinity, minY = inner ? Math.min(0, inner.y - group.y) : -Infinity
  // A card further away than the move cannot be in its way, so look nearby first.
  for (let reach = NEARBY; ; reach *= 2) {
    const zones = zonesWithin(reach, cards, placed, spacing, asNear)
    const { x, y } = shortestMove(zones, minX, minY)
    if (Math.hypot(x, y) <= reach || zones.length === cards.length * placed.length) return { x, y }
  }
}

/** The moves that a pair of cards rules out: those strictly inside. */
interface Zone { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }

/** The zones that a move of at most `reach` can run into. */
function zonesWithin(reach: number, cards: readonly Rect[], placed: readonly Rect[], spacing: CardSpacing, asNear: boolean): Zone[] {
  const gap = (distance: number, min: number, full: number) => asNear && distance >= min ? Math.min(distance, full) : full
  const zones: Zone[] = []
  for (const card of cards) {
    for (const other of placed) {
      const gapX = gap(Math.max(card.x - other.x - other.width, other.x - card.x - card.width), spacing.minX, spacing.gapX)
      const gapY = gap(Math.max(card.y - other.y - other.height, other.y - card.y - card.height), spacing.minY, spacing.gapY)
      const left = Math.floor(other.x - gapX - card.x - card.width), right = Math.ceil(other.x + other.width + gapX - card.x)
      const top = Math.floor(other.y - gapY - card.y - card.height), bottom = Math.ceil(other.y + other.height + gapY - card.y)
      if (left < reach && right > -reach && top < reach && bottom > -reach) zones.push({ left, right, top, bottom })
    }
  }
  return zones
}

function shortestMove(zones: readonly Zone[], minX: number, minY: number): Offset {
  const columns = [...new Set([0, ...zones.flatMap(zone => [zone.left, zone.right])])]
    .filter(x => x >= minX)
    .sort((a, b) => Math.abs(a) - Math.abs(b) || b - a)
  const byTop = zones.toSorted((a, b) => a.top - b.top), byBottom = zones.toSorted((a, b) => b.bottom - a.bottom)
  let best: (Offset & { readonly distance: number }) | undefined
  for (const x of columns) {
    if (best && Math.abs(x) >= best.distance) break
    let down = 0, up = 0
    for (const zone of byTop) if (zone.left < x && x < zone.right && zone.top < down && down < zone.bottom) down = zone.bottom
    for (const zone of byBottom) if (zone.left < x && x < zone.right && zone.top < up && up < zone.bottom) up = zone.top
    const y = up >= minY && -up < down ? up : down
    const distance = Math.hypot(x, y)
    if (!best || distance < best.distance) best = { x, y, distance }
  }
  return best ?? { x: 0, y: 0 }
}

/** A card goes round what is in its way when that is at most this much further than pushing it along. */
const DETOUR = 48

/**
 * Where cards go when some of them (`grown`, containers after a drop) have become larger: a grown card stays, a card it now
 * meets takes a spot near its own that is free of all others, or pushes on the cards behind it where that spot is far, as in
 * a column. Every other card stays. Returns the moved cards; `inner` is the top left corner of the container they are in.
 */
export function makeRoomFor(grown: ReadonlySet<string>, cards: ReadonlyMap<string, Rect>, spacing: CardSpacing, inner?: Offset): ReadonlyMap<string, Offset> {
  const waiting = new Map([...cards].sort(([, a], [, b]) => a.y - b.y || a.x - b.x))
  const settled: Rect[] = []
  const moves = new Map<string, Offset>()
  /** The waiting cards that a settled one is too close to. */
  const met = new Set<string>()
  for (;;) {
    const ids = [...waiting.keys()]
    const id = ids.find(key => met.has(key)) ?? ids.find(key => grown.has(key))
    if (id === undefined) return moves
    const card = waiting.get(id)!
    waiting.delete(id)
    let move: Offset = { x: 0, y: 0 }
    if (met.size > 0) {
      const push = nearestFreeOffset([card], settled, spacing, inner, true)
      const around = nearestFreeOffset([card], [...settled, ...[...waiting].filter(([other]) => !met.has(other)).map(([, other]) => other)], spacing, inner, true)
      move = Math.hypot(around.x, around.y) <= Math.hypot(push.x, push.y) + DETOUR ? around : push
      moves.set(id, move)
    }
    met.delete(id)
    const place = { ...card, x: card.x + move.x, y: card.y + move.y }
    settled.push(place)
    for (const [other, rect] of waiting) {
      const close = cardsTooClose(rect, place, spacing)
      if (close.vertically || close.horizontally) met.add(other)
    }
  }
}
