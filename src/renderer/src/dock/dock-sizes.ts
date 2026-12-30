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
  /** The width the user gave it, where that is more than it has: it gets that back as soon as there is room. */
  readonly own?: number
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
 * Of what it can spare, the panes that are narrower than their own widths first get those back.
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
  const whole = (node: DockTree, axis: Axis) => axis === 'width' ? along(node, axis, id => Math.max(usual(id, axis), pane(id).own ?? 0)) : usual(node, axis)
  const some = (node: DockTree, test: (id: string) => boolean): boolean => typeof node === 'string' ? test(node) : node.children.some(child => some(child, test))
  const roomy = (node: DockTree) => some(node, id => id === room)
  // The pane that gives and takes the room needs only its least size, and so do the panes on either side across the line.
  const needs = (node: DockTree, axis: Axis): number => !roomy(node) ? usual(node, axis) : typeof node === 'string' ? least(node, axis)
    : node.axis === axis ? node.children.reduce((sum, child) => sum + needs(child, axis), 0) : Math.max(...node.children.map(child => roomy(child) ? needs(child, axis) : least(child, axis)))
  const moved = (node: DockTree): node is string => typeof node === 'string' && !pane(node).size

  function lengths(line: readonly DockTree[], axis: Axis, total: number): number[] {
    const sizes = line.map(node => usual(node, axis)), order = line.map((_, index) => index).sort((a, b) => sizes[b]! - sizes[a]!)
    const holder = line.findIndex(node => !moved(node) && roomy(node))
    // The longest by its own width: panes squeezed in a narrow dock can stand in another order.
    const own = line.map(node => whole(node, axis)), longest = [...order].sort((a, b) => own[b]! - own[a]!)
    const fill = holder >= 0 ? holder : longest.find(index => some(line[index]!, id => !!pane(id).size)) ?? 0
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
    // The last to give way is the first to have its own size back.
    let spare = rest() - (holder >= 0 ? needs(line[fill]!, axis) : sizes[fill]!)
    for (const index of order.reverse()) {
      if (spare <= 0) break
      if (index === fill) continue
      const gets = Math.max(0, Math.min(spare, whole(line[index]!, axis) - sizes[index]!))
      sizes[index]! += gets
      spare -= gets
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
 * What the user last gave each group (`own`), what it had once that was settled (`base`), and what it had when the dock was last
 * fitted, `total` wide. Every other width is worked out from `base`, so no width of the dock depends on the ones before it.
 */
interface HeldWidths { readonly total: number; readonly groups: ReadonlyMap<string, { readonly own: number; readonly base: number; readonly now: number; /** Its pane's least width and its own, once the dock was fitted with them. */ readonly least?: number; readonly minimum?: number }> }
const heldWidths = new WeakMap<DockviewApi, HeldWidths>()

/** A group in a saved layout. Dockview has no use for `initialWidth` there: it is the group's own width, where it has less. */
interface SavedGroup { readonly id: string; readonly initialWidth?: number }

/** The widths the groups have in a saved layout, by id, and the ones the user gave them. */
function savedWidths({ root, orientation, width }: SerializedDockview['grid']): Map<string, { readonly own: number; readonly base: number }> {
  type Node = SerializedDockview['grid']['root']
  const widths = new Map<string, { readonly own: number; readonly base: number }>()
  const walk = (node: Node, across: boolean, base: number): void => {
    if (node.type === 'leaf') { const { id, initialWidth = 0 } = node.data as SavedGroup; widths.set(id, { own: Math.max(base, initialWidth), base }) }
    else for (const child of node.data as Node[]) walk(child, !across, across ? child.size ?? 0 : base)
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
  heldWidths.set(api, { total: NaN, groups: new Map([...savedWidths(layout.grid)].filter(([, { base }]) => base > 0).map(([id, widths]) => [id, { ...widths, now: NaN }])) })
}

/**
 * The groups that only gave way when the user dragged a line: it sizes the two parts beside it, and takes what the nearer of
 * them cannot give from the ones behind. A part that grew is beside the line, on the side of those that shrank. Of a column
 * beside it, only the panes as wide as the column were sized: those side by side in it gave way too.
 */
function pushedAside(node: DockTree, before: (id: string) => number, now: (id: string) => number): readonly string[] {
  if (typeof node === 'string') return []
  const ids = (part: DockTree): readonly string[] => typeof part === 'string' ? [part] : part.children.flatMap(ids)
  const changes = node.children.map(child => widthOf(child, now) - widthOf(child, before))
  const grown = changes.findIndex(change => change > 0), first = changes.findIndex(change => change < 0), last = changes.findLastIndex(change => change < 0)
  const oneLine = node.axis === 'width' && first >= 0 && changes.filter(change => change > 0).length === 1 && (first > grown || last < grown)
  const within = (part: DockTree): readonly string[] => typeof part === 'string' ? [] : part.axis === 'width' ? ids(part).filter(id => now(id) < before(id)) : part.children.flatMap(within)
  const beside = first > grown ? grown + 1 : grown - 1
  return node.children.flatMap((child, index) => changes[index] === 0 ? pushedAside(child, before, now) : !oneLine ? [] : index !== grown && index !== beside ? ids(child) : within(child))
}

/**
 * Fits the panes into the dock's width. Each keeps the width the user gave it, and the editor gives and takes the room. In a
 * narrower dock, as in a small window zoomed in, the others give way too, down to their least widths, and below those all in
 * proportion; they have their own widths back with the room. A pane the user sizes meanwhile keeps that width
 * instead, but not one that only gave way to it: that one has its own back once a drag leaves the editor room to spare.
 * Call it after each drag, or it cannot tell the two apart. Each layout of the dock makes the page lay out several times over,
 * so a new size gets one, and what Dockview then reports of it none.
 */
export function fitDock(api: DockviewApi, width = api.width, height = api.height): void {
  if (width <= 0 || api.hasMaximizedGroup()) return
  const groups = new Map(docked(api).map(group => [group.id, group]))
  if (!groups.size) return
  const least = (id: string) => groups.get(id)!.activePanel?.minimumWidth ?? 100, held = heldWidths.get(api)
  if (held?.total === width && api.width === width && held.groups.size === groups.size
    && [...groups].every(([id, group]) => { const was = held.groups.get(id); return was?.now === group.api.width && was.least === least(id) && was.minimum === group.minimumWidth })) return
  const nesting = nestingOf(api, groups), tree = tidy(nesting), sameWidth = !held || held.total === api.width
  const pushed = new Set(sameWidth && tree !== undefined ? pushedAside(tree, id => held?.groups.get(id)?.now ?? groups.get(id)!.api.width, id => groups.get(id)!.api.width) : [])
  const own = new Map([...groups].map(([id, { api: { width: now } }]) => {
    const was = held?.groups.get(id)
    return [id, !was || sameWidth && was.now !== now && !pushed.has(id) ? now : was.own]
  }))
  const share = Math.min(1, width / widthOf(nesting, least))
  // A drag, or a pane that came or went: the widths there are now are the ones to go on from.
  const settles = !held || sameWidth && (held.groups.size !== groups.size || [...groups].some(([id, group]) => held.groups.get(id)?.now !== group.api.width))
  const base = new Map([...groups].map(([id, group]) => [id, settles ? group.api.width : held.groups.get(id)?.base ?? group.api.width]))
  // Dockview may have laid this width out before, but with the least widths of the one before.
  let relaid = api.width !== width
  for (const [id, group] of groups) {
    const minimumWidth = Math.floor(least(id) * share)
    if (group.minimumWidth === minimumWidth) continue
    group.api.setConstraints({ minimumWidth })
    relaid = true
  }
  if (relaid && tree !== undefined) api.layout(width, height, true)
  if ((relaid || held?.total !== width || settles) && tree !== undefined && share === 1) {
    const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: least(id), height: group.minimumHeight }, size: { width: base.get(id)!, height: group.api.height }, own: own.get(id)! }]))
    applySizes(nesting, groups, arrangeDock(tree, panes, { width, height: api.height }, api.getPanel(roomPane)?.group.id))
  }
  heldWidths.set(api, { total: width, groups: new Map([...groups].map(([id, { api: { width: now }, minimumWidth: minimum }]) => [id, { own: own.get(id)!, base: settles ? now : base.get(id)!, now, least: least(id), minimum }])) })
}

/** The layout to save: as it is, with the width the user gave each group that has less of it now. */
export function dockLayout(api: DockviewApi): SerializedDockview {
  const layout = api.toJSON(), room = api.getPanel(roomPane)?.group.id
  if (api.hasMaximizedGroup()) return layout
  const own = new Map(docked(api).flatMap(group => { const width = heldWidth(api, group) ?? 0; return group.id !== room && width > group.api.width ? [[group.id, width] as const] : [] }))
  type Node = SerializedDockview['grid']['root']
  const add = (node: Node): Node => {
    if (node.type !== 'leaf') return { ...node, data: (node.data as Node[]).map(add) } as Node
    const initialWidth = own.get((node.data as SavedGroup).id)
    return initialWidth === undefined ? node : { ...node, data: { ...node.data, initialWidth } } as Node
  }
  return own.size ? { ...layout, grid: { ...layout.grid, root: add(layout.grid.root) } } : layout
}

const tidy = (node: DockTree): DockTree | undefined => typeof node === 'string' ? node : branch(node.axis, node.children.map(tidy))

/**
 * Call before a change that adds, moves or removes the panes `ids` (together, when a group moves), and the result after it.
 * Dockview shares the dock out evenly on each; here `arrangeDock` gives the sizes, from what the other panes had before.
 * A change that asks for no size and leaves the dock nested as it was, such as a tab dropped back on its own header, moved
 * nothing, so every pane then keeps its size.
 */
export function holdDockSizes(api: DockviewApi, ids: readonly string[]): (wanted?: WantedSize) => void {
  return captureSizes(api, ids).restore
}

/** A returned pane can have room along one axis only. Keep a divider the user moves on that
 * axis while the other still has to wait for a larger window. A host resize sets a new baseline. */
export function holdReturnSizes(api: DockviewApi) {
  const { before, own, restore } = captureSizes(api, [])
  const measure = () => new Map(docked(api).map(group => [group, sizeOf(group)]))
  let last = measure(), width = api.width, height = api.height
  function resized(visible: boolean) {
    const next = measure()
    let changed = false
    if (visible && width === api.width && height === api.height && !api.hasMaximizedGroup()) {
      for (const [group, size] of next) {
        const id = group.id, old = last.get(group), kept = before.get(id)
        if (!old || !kept) continue
        const across = size.width !== old.width, down = size.height !== old.height
        if (!across && !down) continue
        if (across) own.set(id, heldWidth(api, group) ?? size.width)
        before.set(id, { width: across ? size.width : kept.width, height: down ? size.height : kept.height })
        changed = true
      }
    }
    last = next
    width = api.width
    height = api.height
    return changed
  }
  return { restore, resized }
}

function captureSizes(api: DockviewApi, ids: readonly string[]) {
  const maximized = api.hasMaximizedGroup()
  const now = () => { const groups = new Map(docked(api).map(group => [group.id, group])); return { groups, nesting: nestingOf(api, groups) } }
  const held = now(), nested = JSON.stringify(held.nesting), before = new Map([...held.groups].map(([id, group]) => [id, sizeOf(group)]))
  const stay = new Set([...held.groups.values()].filter(group => group.panels.some(panel => !ids.includes(panel.id))).map(group => group.id))
  const fitted = heldWidths.get(api)?.total === api.width, own = new Map([...held.groups].map(([id, group]) => [id, heldWidth(api, group) ?? group.api.width]))
  function restore(wanted?: WantedSize) {
    if (maximized) return
    const { groups, nesting } = now(), tree = tidy(nesting), unmoved = !wanted && JSON.stringify(nesting) === nested
    if (tree === undefined || !stay.size) return
    const panes = new Map([...groups].map(([id, group]) => [id, { minimum: { width: group.minimumWidth, height: group.minimumHeight }, ...unmoved || stay.has(id) ? { size: before.get(id), own: own.get(id) } : {}, wanted }]))
    const room = api.getPanel(roomPane)?.group.id
    applySizes(nesting, groups, arrangeDock(tree, panes, { width: api.width, height: api.height }, room))
    if (!fitted) return
    // What a pane had, or asks for, stays its own width where the dock is too narrow for it. The one that takes the room has none.
    const longest = [...stay].sort((a, b) => own.get(b)! - own.get(a)!)[0], fill = room !== undefined && stay.has(room) ? room : longest
    heldWidths.set(api, { total: api.width, groups: new Map([...groups].map(([id, group]) => {
      const { width } = group.api, usual = id === fill ? undefined : stay.has(id) ? own.get(id) : wanted?.('width')
      return [id, { own: Math.max(width, usual ?? 0), base: width, now: width }]
    })) })
  }
  return { restore, before, own }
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
    if (stay.length) panes.set(group.id, { minimum: minimumOf(shown.length ? shown : stay), size: sizeOf(group), own: heldWidth(api, group) })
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
