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

interface Offset { readonly x: number; readonly y: number }

/** More card pairs than this are judged by the dropped cards' common rectangle, which keeps a large drop quick. */
const MAX_ZONES = 2_000

/** How close two cards are, judged along the axis they are stacked on. */
export function cardsTooClose(a: Rect, b: Rect, spacing: CardSpacing): { readonly vertically: boolean; readonly horizontally: boolean } {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return { vertically: overlapX > 0 && overlapY > -spacing.minY, horizontally: overlapY > 0 && overlapX > -spacing.minX }
}

/**
 * The shortest move that takes the dropped cards, as one group, clear of `placed`; zero when they already are. Down and
 * right win a tie. `inner` is the top left corner of the container they are in: they are not moved out past it.
 */
export function nearestFreeOffset(dropped: readonly Rect[], placed: readonly Rect[], spacing: CardSpacing, inner?: Offset): Offset {
  const stay: Offset = { x: 0, y: 0 }
  const blocked = dropped.some(card => placed.some(other => {
    const close = cardsTooClose(card, other, spacing)
    return close.vertically || close.horizontally
  }))
  if (!blocked) return stay
  const group = union(dropped)
  const cards = dropped.length * placed.length > MAX_ZONES ? [group] : dropped
  // Each pair of cards rules out the moves strictly inside one rectangle.
  const zones = cards.flatMap(card => placed.map(other => ({
    left: Math.floor(other.x - spacing.gapX - card.x - card.width),
    right: Math.ceil(other.x + other.width + spacing.gapX - card.x),
    top: Math.floor(other.y - spacing.gapY - card.y - card.height),
    bottom: Math.ceil(other.y + other.height + spacing.gapY - card.y)
  })))
  const minX = inner ? Math.min(0, inner.x - group.x) : -Infinity, minY = inner ? Math.min(0, inner.y - group.y) : -Infinity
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
  return best ? { x: best.x, y: best.y } : stay
}
