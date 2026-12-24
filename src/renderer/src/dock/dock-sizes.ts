import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, SerializedDockview } from 'dockview-react'
import type { Rect } from '../docking-guides'

type Axis = 'width' | 'height'
type Sizes = Readonly<Record<Axis, number>>
export type DockSizes = Partial<Record<Axis, { readonly size: number; readonly total: number }>>

/** The axis a pane docked on this side of another has a size of its own along. */
export const dockAxis = (position: string | undefined): Axis | undefined =>
  position === 'left' || position === 'right' ? 'width' : position === 'top' || position === 'bottom' || position === 'above' || position === 'below' ? 'height' : undefined

/** A remembered size in a dock that is now `total` long: a pane that had more than half of it leaves the others what they had. */
export const sizeNow = (saved: { readonly size: number; readonly total: number }, total: number): number =>
  saved.size > saved.total / 2 ? saved.size + total - saved.total : saved.size

/** The docked groups by id: a branch's children stand in a line along its axis. */
export type DockTree = string | { readonly axis: Axis; readonly children: readonly DockTree[] }

/** A pane that stays has the size it had; one that is added or moved has what it asks for, if anything, along each axis. */
export interface DockPane {
  readonly minimum: Sizes
  readonly size?: Sizes
  readonly wanted?: WantedSize
}

/** What a pane that is added or moved asks for along each axis; undefined shares the room of the pane that gives it. */
export type WantedSize = (axis: Axis) => number | undefined

/** The pane both workspaces are arranged around, so it gives and takes the room whenever it is docked. */
const roomPane = 'editor'

/** A line without the lines Dockview may leave in it with one pane, or along the same axis. */
function branch(axis: Axis, children: readonly (DockTree | undefined)[]): DockTree | undefined {
  const line = children.flatMap(child => child === undefined ? [] : typeof child !== 'string' && child.axis === axis ? child.children : [child])
  return line.length > 1 ? { axis, children: line } : line[0]
}

/** `tree` with the pane `id` docked on that side of `target`, or of the whole dock. */
export function dockBeside(tree: DockTree, id: string, side: string, target?: string): DockTree {
  const axis = dockAxis(side)!, first = side === 'left' || side === 'top'
  const join = (node: DockTree) => branch(axis, first ? [id, node] : [node, id])!
  const walk = (node: DockTree): DockTree => node === target ? join(node) : typeof node === 'string' ? node : branch(node.axis, node.children.map(walk))!
  return target === undefined ? join(tree) : walk(tree)
}

/**
 * Where each pane of `tree` goes in a dock of that size. Every pane that stays keeps its size, a moved one gets what it asks
 * for, and in each line the part with the pane `room` in it, or else the longest that stays, gives or takes the difference.
 */
export function arrangeDock(tree: DockTree, panes: ReadonlyMap<string, DockPane>, dock: Sizes, room?: string): Map<string, Rect> {
  const pane = (id: string) => panes.get(id)!
  const along = (node: DockTree, axis: Axis, size: (id: string) => number): number => {
    if (typeof node === 'string') return size(node)
    const sizes = node.children.map(child => along(child, axis, size))
    return node.axis === axis ? sizes.reduce((sum, value) => sum + value, 0) : Math.max(...sizes)
  }
  const least = (node: DockTree, axis: Axis) => along(node, axis, id => pane(id).minimum[axis])
  const usual = (node: DockTree, axis: Axis) => along(node, axis, id => Math.max(pane(id).minimum[axis], Math.round(pane(id).size?.[axis] ?? pane(id).wanted?.(axis) ?? 0)))
  const some = (node: DockTree, test: (id: string) => boolean): boolean => typeof node === 'string' ? test(node) : node.children.some(child => some(child, test))
  const moved = (node: DockTree): node is string => typeof node === 'string' && !pane(node).size

  function lengths(line: readonly DockTree[], axis: Axis, total: number): number[] {
    const sizes = line.map(node => usual(node, axis)), order = line.map((_, index) => index).sort((a, b) => sizes[b]! - sizes[a]!)
    const holder = line.findIndex(node => !moved(node) && some(node, id => id === room))
    const fill = holder >= 0 ? holder : order.find(index => some(line[index]!, id => !!pane(id).size)) ?? 0
    const rest = () => total - sizes.reduce((sum, size, index) => index === fill ? sum : sum + size, 0)
    for (const [index, node] of line.entries()) {
      if (index === fill || !moved(node) || pane(node).wanted?.(axis) !== undefined) continue
      sizes[index] = 0
      sizes[index] = Math.max(least(node, axis), Math.floor(rest() / 2))
    }
    // In a dock too small for all of them the newcomer gives way first, then the longest.
    let short = least(line[fill]!, axis) - rest()
    for (const index of order.sort((a, b) => Number(moved(line[b]!)) - Number(moved(line[a]!)))) {
      if (short <= 0) break
      if (index === fill) continue
      const gives = Math.min(short, sizes[index]! - least(line[index]!, axis))
      sizes[index]! -= gives
      short -= gives
    }
    sizes[fill] = rest()
    return sizes
  }

  const boxes = new Map<string, Rect>()
  const place = (node: DockTree, box: Rect): void => {
    if (typeof node === 'string') { boxes.set(node, box); return }
    let { x, y } = box
    for (const [index, size] of lengths(node.children, node.axis, box[node.axis]).entries()) {
      place(node.children[index]!, { ...box, x, y, [node.axis]: size })
      if (node.axis === 'width') x += size; else y += size
    }
  }
  place(tree, { x: 0, y: 0, ...dock })
  return boxes
}

const docked = (api: DockviewApi) => api.groups.filter(group => group.api.location.type === 'grid' && group.api.isVisible)
const sizeOf = (group: DockviewGroupPanel): Sizes => ({ width: group.api.width, height: group.api.height })

/** The dock as Dockview nests it, with only these groups. */
function nestingOf(api: DockviewApi, groups: ReadonlyMap<string, unknown>): DockTree {
  type Node = SerializedDockview['grid']['root']
  const { root, orientation } = api.toJSON().grid
  const walk = (node: Node, axis: Axis): DockTree[] => {
    if (node.type !== 'leaf') return [{ axis, children: (node.data as Node[]).flatMap(child => walk(child, axis === 'width' ? 'height' : 'width')) }]
    const { id } = node.data as { id: string }
    return groups.has(id) ? [id] : []
  }
  return walk(root, orientation === 'HORIZONTAL' ? 'width' : 'height')[0]!
}

/**
 * Fits the panes into a dock narrower than their least widths together, as in a small window zoomed in: each then gives way
 * in proportion. Once there is room each has its own least width back, and the editor the rest.
 */
export function fitDock(api: DockviewApi, width = api.width): void {
  if (width <= 0 || api.hasMaximizedGroup()) return
  const groups = new Map(docked(api).map(group => [group.id, group]))
  if (!groups.size) return
  const nesting = nestingOf(api, groups), own = (id: string) => groups.get(id)!.activePanel?.minimumWidth ?? 100
  const least = (node: DockTree): number => typeof node === 'string' ? own(node) : node.children.map(least).reduce((sum, value) => node.axis === 'width' ? sum + value : Math.max(sum, value), 0)
  const share = Math.min(1, width / least(nesting)), squeezed = [...groups].some(([id, group]) => group.minimumWidth < own(id))
  let changed = false
  for (const [id, group] of groups) {
    const minimumWidth = Math.floor(own(id) * share)
    if (group.minimumWidth === minimumWidth) continue
    group.api.setConstraints({ minimumWidth })
    changed = true
  }
  if (!changed || share === 1 && !squeezed) return
  // Dockview may have laid this width out with the least widths of before.
  api.layout(width, api.height, true)
  const tree = tidy(nesting)
  if (share < 1 || tree === undefined) return
  const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: own(id), height: group.minimumHeight }, size: { width: own(id), height: group.api.height } }]))
  applySizes(nesting, groups, arrangeDock(tree, panes, { width, height: api.height }, api.getPanel(roomPane)?.group.id))
}

const tidy = (node: DockTree): DockTree | undefined => typeof node === 'string' ? node : branch(node.axis, node.children.map(tidy))

/**
 * Call before a change that adds, moves or removes the panes `ids` (together, when a group moves), and the result after it.
 * Dockview shares the dock out evenly on each; here `arrangeDock` gives the sizes, from what the other panes had before.
 * A change that asks for no size and leaves the dock nested as it was, such as a tab dropped back on its own header, moved
 * nothing, so every pane then keeps its size.
 */
export function holdDockSizes(api: DockviewApi, ids: readonly string[]): (wanted?: WantedSize) => void {
  if (api.hasMaximizedGroup()) return () => {}
  const now = () => { const groups = new Map(docked(api).map(group => [group.id, group])); return { groups, nesting: nestingOf(api, groups) } }
  const held = now(), nested = JSON.stringify(held.nesting), before = new Map([...held.groups].map(([id, group]) => [id, sizeOf(group)]))
  const stay = new Set([...held.groups.values()].filter(group => group.panels.some(panel => !ids.includes(panel.id))).map(group => group.id))
  return wanted => {
    const { groups, nesting } = now(), tree = tidy(nesting), unmoved = !wanted && JSON.stringify(nesting) === nested
    if (tree === undefined || !stay.size) return
    const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: group.minimumWidth, height: group.minimumHeight }, size: unmoved || stay.has(id) ? before.get(id) : undefined, wanted }]))
    applySizes(nesting, groups, arrangeDock(tree, panes, { width: api.width, height: api.height }, api.getPanel(roomPane)?.group.id))
  }
}

/** Outer lines first. Dockview settles a resize at the far end of a line, so setting all but its last leaves that one right too. */
function applySizes(node: DockTree, groups: ReadonlyMap<string, DockviewGroupPanel>, boxes: ReadonlyMap<string, Rect>): void {
  if (typeof node === 'string') return
  const { axis, children } = node
  // A column takes its width from any pane that spans it, and a row its height. One of rows only gets what the others leave.
  const spans = children.map(child => typeof child === 'string' ? child : child.children.find(item => typeof item === 'string'))
  const set = spans.includes(undefined) ? spans : spans.slice(0, -1)
  // Twice: Dockview leaves a moved pane under its least size until the first resize, which takes that from the panes already set.
  for (const id of [...set, ...set]) {
    if (id === undefined) continue
    const { api } = groups.get(id)!, size = boxes.get(id)![axis]
    if (api[axis] !== size) api.setSize({ [axis]: size })
  }
  for (const child of children) applySizes(child, groups, boxes)
}

/**
 * Where the panes `ids`, dragged together, land when they dock on that side of `target`, or of the whole dock: what
 * `holdDockSizes` then gives them. `minimum` is for a pane from another window. Undefined when nothing here keeps its size.
 */
export function dockLanding(api: DockviewApi, ids: readonly string[], side: string, wanted: WantedSize | undefined, minimum: Sizes, target?: DockviewGroupPanel): Rect | undefined {
  if (!dockAxis(side) || api.hasMaximizedGroup()) return undefined
  const minimumOf = (panels: readonly IDockviewPanel[]): Sizes => ({ width: Math.max(...panels.map(panel => panel.minimumWidth ?? 100)), height: Math.max(...panels.map(panel => panel.minimumHeight ?? 100)) })
  const panes = new Map<string, DockPane>()
  for (const group of docked(api)) {
    const stay = group.panels.filter(panel => !ids.includes(panel.id)), shown = stay.filter(panel => panel === group.activePanel)
    if (stay.length) panes.set(group.id, { minimum: minimumOf(shown.length ? shown : stay), size: sizeOf(group) })
  }
  const tree = tidy(nestingOf(api, panes)), moved = 'moved'
  if (tree === undefined || target && !panes.has(target.id)) return undefined
  const room = ids.includes(roomPane) ? moved : api.getPanel(roomPane)?.group.id, panels = ids.flatMap(id => api.getPanel(id) ?? [])
  panes.set(moved, { minimum: panels.length ? minimumOf(panels) : minimum, wanted })
  return arrangeDock(dockBeside(tree, moved, side, target?.id), panes, { width: api.width, height: api.height }, room).get(moved)
}

/** Runs a change of the panes `ids` between the two halves of `holdDockSizes`. */
export function keepDockSizes(api: DockviewApi, ids: readonly string[], change: () => void, wanted?: WantedSize): void {
  const settled = holdDockSizes(api, ids)
  change()
  settled(wanted)
}
