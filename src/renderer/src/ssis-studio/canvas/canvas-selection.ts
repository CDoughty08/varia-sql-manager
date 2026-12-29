import type { Rect } from '../../plans/geometry'

interface CanvasItem extends Rect {
  readonly id: string
  readonly parentId?: string | null
}

/**
 * The item after (1) or before (-1) the selected ones as the diagram reads: from top to bottom, then from left to right,
 * with a container before what is in it. The first or the last one without a selection, and none past either end.
 */
export function itemBeside(items: readonly CanvasItem[], selected: ReadonlySet<string>, step: 1 | -1): string | undefined {
  const ids = new Set(items.map(item => item.id)), inside = new Map<string | null, CanvasItem[]>()
  for (const item of items) {
    const parent = item.parentId && ids.has(item.parentId) ? item.parentId : null
    inside.set(parent, [...inside.get(parent) ?? [], item])
  }
  const read = (parent: string | null): string[] => (inside.get(parent) ?? []).sort((a, b) => a.y - b.y || a.x - b.x).flatMap(item => [item.id, ...read(item.id)])
  const order = read(null), at = step > 0 ? order.findLastIndex(id => selected.has(id)) : order.findIndex(id => selected.has(id))
  return at < 0 ? order.at(step > 0 ? 0 : -1) : order[at + step]
}
