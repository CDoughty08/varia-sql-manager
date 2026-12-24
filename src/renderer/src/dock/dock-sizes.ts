import type { DockviewApi, DockviewGroupPanel } from 'dockview-react'

type Axis = 'width' | 'height'
type Sizes = Readonly<Record<Axis, number>>
export type DockSizes = Partial<Record<Axis, { readonly size: number; readonly total: number }>>

/** The axis a pane docked on this side of another has a size of its own along. */
export const dockAxis = (position: string | undefined): Axis | undefined =>
  position === 'left' || position === 'right' ? 'width' : position === 'top' || position === 'bottom' || position === 'above' || position === 'below' ? 'height' : undefined

/** A remembered size in a dock that is now `total` long: a pane that had more than half of it leaves the others what they had. */
export const sizeNow = (saved: { readonly size: number; readonly total: number }, total: number): number =>
  saved.size > saved.total / 2 ? saved.size + total - saved.total : saved.size

/**
 * The sizes to set, in order, along a line of panes: each its wanted one, and `fill` the rest. Dockview settles a resize
 * at the far end of the line, so setting every pane but the last leaves the last one right as well.
 */
export function lineSizes<T>(line: readonly { readonly pane: T; readonly size: number }[], wanted: ReadonlyMap<T, number>, fill: T): (readonly [T, number])[] {
  const total = line.reduce((sum, item) => sum + item.size, 0)
  const rest = line.reduce((sum, item) => item.pane === fill ? sum : sum + (wanted.get(item.pane) ?? item.size), 0)
  return line.slice(0, -1).map(item => [item.pane, item.pane === fill ? total - rest : wanted.get(item.pane) ?? item.size] as const)
}

/** What a pane that is added or moved asks for along each axis; undefined leaves it what Dockview gave it. */
export type WantedSize = (axis: Axis) => number | undefined

/**
 * Call before a change that adds, moves or removes the panes `ids` (together, when a group moves), and the result after it.
 * Dockview shares the dock out evenly on each; here the other panes keep the sizes they had, the changed ones take what
 * `wanted` asks for, and the largest other pane gives or takes the difference.
 */
export function holdDockSizes(api: DockviewApi, ids: readonly string[]): (wanted?: WantedSize) => void {
  const docked = () => api.groups.filter(group => group.api.location.type === 'grid' && group.api.isVisible)
  const sizeOf = (group: DockviewGroupPanel): Sizes => ({ width: group.api.width, height: group.api.height })
  if (api.hasMaximizedGroup()) return () => {}
  const before = new Map(docked().filter(group => group.panels.some(panel => !ids.includes(panel.id))).map(group => [group, sizeOf(group)]))
  return (wanted = () => undefined) => settle(api, ids, docked(), before, wanted)
}

function settle(api: DockviewApi, ids: readonly string[], groups: readonly DockviewGroupPanel[], before: ReadonlyMap<DockviewGroupPanel, Sizes>, wanted: WantedSize): void {
  const kept = groups.filter(group => before.has(group))
  if (!kept.length) return
  const area = (group: DockviewGroupPanel) => before.get(group)!.width * before.get(group)!.height
  const fill = kept.reduce((largest, group) => area(group) > area(largest) ? group : largest)
  const moved = ids.map(id => api.getPanel(id)?.group).find(group => group)
  for (const axis of ['width', 'height'] as const) {
    const across = axis === 'width', box = fill.element.getBoundingClientRect()
    const middle = across ? box.y + box.height / 2 : box.x + box.width / 2
    const line = groups.map(group => ({ pane: group, size: group.api[axis], box: group.element.getBoundingClientRect() }))
      .filter(({ box }) => across ? box.y <= middle && box.bottom > middle : box.x <= middle && box.right > middle)
      .sort((a, b) => across ? a.box.x - b.box.x : a.box.y - b.box.y)
    if (line.length < 2) continue
    const sizes = new Map([...before].map(([group, size]) => [group, size[axis]]))
    if (moved && !before.has(moved)) sizes.set(moved, wanted(axis) ?? moved.api[axis])
    for (const [group, size] of lineSizes(line, sizes, fill)) if (group.api[axis] !== size) group.api.setSize({ [axis]: size })
  }
}

/** Runs a change of the pane `id` between the two halves of `holdDockSizes`. */
export function keepDockSizes(api: DockviewApi, id: string, change: () => void, wanted?: WantedSize): void {
  const settled = holdDockSizes(api, [id])
  change()
  settled(wanted)
}
