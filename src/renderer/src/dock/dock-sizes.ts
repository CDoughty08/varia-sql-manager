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

/** What the user last gave each group (`own`), and what it had when the dock was last fitted, `total` wide. */
interface HeldWidths { readonly total: number; readonly groups: ReadonlyMap<string, { readonly own: number; readonly now: number }> }
const heldWidths = new WeakMap<DockviewApi, HeldWidths>()

/** The widths the groups have in a saved layout, by id. */
function savedWidths({ root, orientation, width }: SerializedDockview['grid']): Map<string, number> {
  type Node = SerializedDockview['grid']['root']
  const widths = new Map<string, number>()
  const walk = (node: Node, across: boolean, own: number): void => {
    if (node.type === 'leaf') widths.set((node.data as { id: string }).id, own)
    else for (const child of node.data as Node[]) walk(child, !across, across ? child.size ?? 0 : own)
  }
  walk(root, orientation === 'HORIZONTAL', width)
  return widths
}

/** What the user gave a group when it was last fitted into the dock as it is now; undefined once either has changed. */
function heldWidth(api: DockviewApi, group: DockviewGroupPanel): number | undefined {
  const held = heldWidths.get(api), width = held?.total === api.width ? held.groups.get(group.id) : undefined
  return width?.now === group.api.width ? width.own : undefined
}

/**
 * A group's width to remember when its panes leave the dock, for `sizeNow`. In a dock too narrow for the widths the user gave
 * its groups that is the one it has in a dock with room for all of them, not the one it was squeezed to.
 */
export function widthToKeep(api: DockviewApi, group: DockviewGroupPanel): { readonly size: number; readonly total: number } {
  const shown = { size: group.api.width, total: api.width }
  const groups = new Map(docked(api).map(item => [item.id, item])), room = api.getPanel(roomPane)?.group.id
  const own = (item: DockviewGroupPanel) => heldWidth(api, item) ?? item.api.width
  if (api.hasMaximizedGroup() || !groups.has(group.id) || ![...groups.values()].some(item => item.id !== room && own(item) > item.api.width)) return shown
  const tree = tidy(nestingOf(api, groups))
  if (tree === undefined) return shown
  const panes = new Map([...groups].map(([id, item]) => [id, { minimum: { width: item.activePanel?.minimumWidth ?? 100, height: item.minimumHeight }, size: { width: own(item), height: item.api.height } }]))
  // So wide that the pane which takes the room has more than half of it, which leaves the others their widths in any dock.
  const total = 2 * [...panes.values()].reduce((sum, { size, minimum }) => sum + Math.max(size.width, minimum.width), 0) + 1
  return { size: arrangeDock(tree, panes, { width: total, height: api.height }, room).get(group.id)!.width, total }
}

/** The width of `node` when its panes have these. */
const widthOf = (node: DockTree, pane: (id: string) => number): number =>
  typeof node === 'string' ? pane(node) : node.children.map(child => widthOf(child, pane)).reduce((sum, value) => node.axis === 'width' ? sum + value : Math.max(sum, value), 0)

/** Call once `layout` is loaded: its widths are the user's now, whatever the dock's own width made of them. */
export function holdSavedWidths(api: DockviewApi, layout: SerializedDockview): void {
  // It fits no dock, so the next fit takes these widths over the ones the panes have.
  heldWidths.set(api, { total: NaN, groups: new Map([...savedWidths(layout.grid)].filter(([, own]) => own > 0).map(([id, own]) => [id, { own, now: NaN }])) })
}

/**
 * The groups that only gave way when the user dragged a line: it sizes the two parts beside it, and takes what the nearer of
 * them cannot give from the ones behind. A part that grew is beside the line, on the side of those that shrank.
 */
function pushedAside(node: DockTree, before: (id: string) => number, now: (id: string) => number): readonly string[] {
  if (typeof node === 'string') return []
  const ids = (part: DockTree): readonly string[] => typeof part === 'string' ? [part] : part.children.flatMap(ids)
  const changes = node.children.map(child => widthOf(child, now) - widthOf(child, before))
  const grown = changes.findIndex(change => change > 0), first = changes.findIndex(change => change < 0), last = changes.findLastIndex(change => change < 0)
  const oneLine = node.axis === 'width' && first >= 0 && changes.filter(change => change > 0).length === 1 && (first > grown || last < grown)
  const beside = first > grown ? grown + 1 : grown - 1
  return node.children.flatMap((child, index) => changes[index] === 0 ? pushedAside(child, before, now) : oneLine && index !== grown && index !== beside ? ids(child) : [])
}

/**
 * Fits the panes into the dock's width. Each keeps the width the user gave it, and the editor gives and takes the room. In a
 * narrower dock, as in a small window zoomed in, the others give way too, down to their least widths, and below those all in
 * proportion; they have their own widths back with the room. A pane the user sizes meanwhile keeps that width
 * instead, but not one that only gave way to it. Call it after each drag, or it cannot tell the two apart.
 */
export function fitDock(api: DockviewApi, width = api.width): void {
  if (width <= 0 || api.hasMaximizedGroup()) return
  const groups = new Map(docked(api).map(group => [group.id, group]))
  if (!groups.size) return
  const nesting = nestingOf(api, groups), tree = tidy(nesting), least = (id: string) => groups.get(id)!.activePanel?.minimumWidth ?? 100
  const held = heldWidths.get(api), sameWidth = !held || held.total === api.width
  const pushed = new Set(sameWidth && tree !== undefined ? pushedAside(tree, id => held?.groups.get(id)?.now ?? groups.get(id)!.api.width, id => groups.get(id)!.api.width) : [])
  const own = new Map([...groups].map(([id, { api: { width: now } }]) => {
    const was = held?.groups.get(id)
    return [id, !was || sameWidth && was.now !== now && !pushed.has(id) ? now : was.own]
  }))
  const share = Math.min(1, width / widthOf(nesting, least))
  let changed = held?.total !== width || api.width !== width
  for (const [id, group] of groups) {
    const minimumWidth = Math.floor(least(id) * share)
    if (group.minimumWidth === minimumWidth) continue
    group.api.setConstraints({ minimumWidth })
    changed = true
  }
  if (changed && tree !== undefined) {
    // Dockview may have laid this width out with the least widths of before.
    api.layout(width, api.height, true)
    if (share === 1) {
      const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: least(id), height: group.minimumHeight }, size: { width: own.get(id)!, height: group.api.height } }]))
      applySizes(nesting, groups, arrangeDock(tree, panes, { width, height: api.height }, api.getPanel(roomPane)?.group.id))
    }
  }
  heldWidths.set(api, { total: width, groups: new Map([...groups].map(([id, group]) => [id, { own: own.get(id)!, now: group.api.width }])) })
}

/** The layout to save: in a dock too narrow for the widths the user gave its panes, the one with room for them. */
export function dockLayout(api: DockviewApi): SerializedDockview {
  const layout = api.toJSON(), held = heldWidths.get(api), groups = new Map(docked(api).map(group => [group.id, group]))
  if (held?.total !== api.width || !groups.size || api.hasMaximizedGroup() || [...groups.keys()].some(id => !held.groups.has(id))) return layout
  const nesting = nestingOf(api, groups), tree = tidy(nesting), room = api.getPanel(roomPane)?.group.id
  if (tree === undefined) return layout
  const least = (id: string) => groups.get(id)!.activePanel?.minimumWidth ?? 100
  const own = (id: string) => { const { own, now } = held.groups.get(id)!, { width } = groups.get(id)!.api; return Math.max(least(id), now === width ? own : width) }
  const has = (node: DockTree): boolean => typeof node === 'string' ? node === room : node.children.some(has)
  // The editor gives and takes the room, so it needs only its least width, and so do the panes above and below it.
  const needs = (node: DockTree): number => !has(node) ? widthOf(node, own) : typeof node === 'string' ? least(node)
    : node.axis === 'width' ? node.children.reduce((sum, child) => sum + needs(child), 0) : Math.max(...node.children.map(child => has(child) ? needs(child) : widthOf(child, least)))
  const width = needs(tree)
  if (width <= api.width) return layout
  const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: least(id), height: group.minimumHeight }, size: { width: own(id), height: group.api.height } }]))
  const boxes = arrangeDock(tree, panes, { width, height: api.height }, room)
  type Node = SerializedDockview['grid']['root']
  const idsIn = (node: Node): string[] => node.type === 'leaf' ? [(node.data as { id: string }).id] : (node.data as Node[]).flatMap(idsIn)
  const widen = (node: Node, across: boolean): Node => {
    if (node.type === 'leaf') return node
    return { ...node, data: (node.data as Node[]).map(child => {
      const places = across ? idsIn(child).flatMap(id => boxes.get(id) ?? []) : []
      const size = places.length ? Math.max(...places.map(({ x, width }) => x + width)) - Math.min(...places.map(({ x }) => x)) : child.size
      return { ...widen(child, !across), size }
    }) } as Node
  }
  const { grid } = layout, across = grid.orientation === 'HORIZONTAL', root = widen(grid.root, across)
  return { ...layout, grid: { ...grid, width, root: across ? root : { ...root, size: width } as Node } }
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
  const fitted = heldWidths.get(api)?.total === api.width, own = new Map([...held.groups].map(([id, group]) => [id, heldWidth(api, group) ?? group.api.width]))
  return wanted => {
    const { groups, nesting } = now(), tree = tidy(nesting), unmoved = !wanted && JSON.stringify(nesting) === nested
    if (tree === undefined || !stay.size) return
    const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: group.minimumWidth, height: group.minimumHeight }, size: unmoved || stay.has(id) ? before.get(id) : undefined, wanted }]))
    const room = api.getPanel(roomPane)?.group.id
    applySizes(nesting, groups, arrangeDock(tree, panes, { width: api.width, height: api.height }, room))
    if (!fitted) return
    // What a pane had, or asks for, stays its own width where the dock is too narrow for it. The one that takes the room has none.
    const longest = [...stay].sort((a, b) => own.get(b)! - own.get(a)!)[0], fill = room !== undefined && stay.has(room) ? room : longest
    heldWidths.set(api, { total: api.width, groups: new Map([...groups].map(([id, group]) => {
      const { width } = group.api, usual = id === fill ? undefined : stay.has(id) ? own.get(id) : wanted?.('width')
      return [id, { own: Math.max(width, usual ?? 0), now: width }]
    })) })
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
