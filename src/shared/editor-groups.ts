import { z } from 'zod'
import type { SerializedDockview } from 'dockview-react'
import { editorPopoutLimits } from './popouts'

/**
 * Editor groups (docs/editor-groups.md): the query editor panel holds the open documents in groups, each with its own tab
 * strip and editor, split side by side, as VS Code's editor groups are. Hot exit keeps their arrangement with
 * the documents it keeps, by each document's place in the kept list (`EditorGroupsLayout`): Dockview's own layout names
 * panels by document id, and ids do not outlive the process.
 */
export const editorGroupLimits = {
  /** Groups at once per window; a split that would make more in a window is refused. */
  groups: 16,
  /** Total groups across the main window and all OS query popouts (matches sessionLimits.documents). */
  maxTotalGroups: 64,
  /** Splits within splits. */
  depth: 8,
  /** Nodes across the grid and OS query windows. */
  nodes: 128,
  /** OS query popout windows at once (matches editorPopoutLimits.maxWindows). */
  windows: 16,
  /** Kept documents (`sessionLimits.documents`), the highest place a group may name. */
  documents: 64
} as const

/** Window-qualified group ID (`main:<localId>` or `<windowId>:<localId>`) so Dockview group IDs never collide across windows. */
export const windowGroupId = (windowId: string | undefined, localGroupId: string): string => `${windowId || 'main'}:${localGroupId}`
/** Splits a window-qualified group ID back into its owning window (`undefined` for main) and local Dockview group ID. */
export function parseWindowGroupId(id: string): { readonly windowId?: string; readonly localId: string } {
  const sep = id.indexOf(':')
  if (sep < 0) return { localId: id }
  const prefix = id.slice(0, sep), localId = id.slice(sep + 1)
  return !prefix || prefix === 'main' ? { localId } : { windowId: prefix, localId }
}

export type EditorGroupOrientation = 'HORIZONTAL' | 'VERTICAL'
/** Requested shelf heights, independent of the current width and number of open tabs. */
export interface EditorTabRows { readonly pinned: number; readonly unpinned: number }
/** A group, its documents by their place in the kept list, in tab order, and the one it shows; or a split of groups. */
export type EditorGroupNode =
  | { readonly type: 'leaf'; readonly views: readonly number[]; readonly active?: number; readonly size?: number; readonly tabRows?: EditorTabRows }
  | { readonly type: 'branch'; readonly children: readonly EditorGroupNode[]; readonly size?: number }
export interface EditorFloatingGroup {
  readonly root: EditorGroupNode
  /** The direction of the root split, when the floating group is a split of groups. */
  readonly orientation?: EditorGroupOrientation
  readonly position: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
}
/** Screen-space DIP bounds for a persisted OS query popout window. */
export interface EditorPopoutBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}
/** A persisted OS query popout window with its own full Dockview split tree, shelf row heights, and screen bounds. */
export interface EditorPopoutWindow {
  readonly id: string
  readonly root: EditorGroupNode
  readonly orientation: EditorGroupOrientation
  readonly width: number
  readonly height: number
  /** Active leaf index within this window's split tree (`0..windowGroups-1`). */
  readonly activeGroup?: number
  readonly bounds: EditorPopoutBounds
}
/** The editor groups as hot exit keeps them: main grid (root is a split), legacy floating groups, OS query windows, and global active group. */
export interface EditorGroupsLayout {
  readonly root: EditorGroupNode
  readonly orientation: EditorGroupOrientation
  readonly width: number
  readonly height: number
  readonly floating?: readonly EditorFloatingGroup[]
  readonly windows?: readonly EditorPopoutWindow[]
  /** The active group's place among all groups: main grid's leaves in order, then legacy floating or OS query windows' leaves in order. */
  readonly activeGroup?: number
}

const dimension = z.number().finite().min(0).max(32_000)
const place = z.int().min(0).max(editorGroupLimits.documents - 1)
const tabRowsSchema = z.object({ pinned: z.int().min(1), unpinned: z.int().min(1) }).strict()
const nodeSchema: z.ZodType<EditorGroupNode> = z.lazy(() => z.discriminatedUnion('type', [
  z.object({ type: z.literal('leaf'), views: z.array(place).min(1).max(editorGroupLimits.documents), active: place.optional(), size: dimension.optional(), tabRows: tabRowsSchema.optional() }).strict(),
  z.object({ type: z.literal('branch'), children: z.array(nodeSchema).max(editorGroupLimits.nodes), size: dimension.optional() }).strict()
]))
const orientation = z.enum(['HORIZONTAL', 'VERTICAL'])
const coordinate = z.number().finite().min(-32_000).max(32_000)
const popoutCoordinate = z.int().min(-32_000).max(32_000)
const popoutBoundsSchema = z.object({
  x: popoutCoordinate,
  y: popoutCoordinate,
  width: z.int().min(editorPopoutLimits.minWidth).max(editorPopoutLimits.maxSize),
  height: z.int().min(editorPopoutLimits.minHeight).max(editorPopoutLimits.maxSize)
}).strict()
const popoutWindowSchema: z.ZodType<EditorPopoutWindow> = z.object({
  id: z.uuid(),
  root: nodeSchema,
  orientation,
  width: dimension,
  height: dimension,
  activeGroup: z.int().min(0).max(editorGroupLimits.groups - 1).optional(),
  bounds: popoutBoundsSchema
}).strict()
/** A strict check of a kept layout: limits, each document in one group at most, unique popout window ids, and valid actives. */
export const editorGroupsLayoutSchema: z.ZodType<EditorGroupsLayout> = z.object({
  root: nodeSchema, orientation, width: dimension, height: dimension,
  floating: z.array(z.object({ root: nodeSchema, orientation: orientation.optional(), position: z.object({ left: coordinate, top: coordinate, width: dimension.min(1), height: dimension.min(1) }).strict() }).strict()).max(editorGroupLimits.groups).optional(),
  windows: z.array(popoutWindowSchema).min(1).max(editorGroupLimits.windows).optional(),
  activeGroup: z.int().min(0).max(editorGroupLimits.maxTotalGroups - 1).optional()
}).strict().superRefine((layout, context) => {
  const seen = new Set<number>()
  const windowIds = new Set<string>()
  let nodes = 0, totalGroups = 0, mainGroups = 0
  const walk = (node: EditorGroupNode, depth: number, onLeaf: () => void) => {
    if (++nodes > editorGroupLimits.nodes || depth > editorGroupLimits.depth) { context.addIssue({ code: 'custom', message: 'The editor groups are too complex.' }); return }
    if (node.type === 'branch') {
      if (depth > 0 && node.children.length === 0) { context.addIssue({ code: 'custom', message: 'An editor split must hold at least one group.' }); return }
      node.children.forEach(child => walk(child, depth + 1, onLeaf))
      return
    }
    totalGroups++
    onLeaf()
    if (node.active !== undefined && !node.views.includes(node.active)) context.addIssue({ code: 'custom', message: 'A group shows a document it does not hold.' })
    for (const view of node.views) {
      if (seen.has(view)) context.addIssue({ code: 'custom', message: 'A document is in more than one group.' })
      seen.add(view)
    }
  }
  if (layout.floating !== undefined && layout.windows !== undefined) context.addIssue({ code: 'custom', message: 'A layout cannot mix legacy floating groups and editor windows.' })
  if (layout.root.type !== 'branch') context.addIssue({ code: 'custom', message: 'The editor grid must be a split.' })
  walk(layout.root, 0, () => { mainGroups++ })
  for (const floating of layout.floating ?? []) walk(floating.root, 1, () => { mainGroups++ })
  if (mainGroups > editorGroupLimits.groups) context.addIssue({ code: 'custom', message: 'There are too many editor groups.' })
  for (const win of layout.windows ?? []) {
    const normalizedId = win.id.toLowerCase()
    if (windowIds.has(normalizedId)) context.addIssue({ code: 'custom', message: 'Duplicate editor window id.' })
    windowIds.add(normalizedId)
    if (win.root.type !== 'branch') context.addIssue({ code: 'custom', message: 'An editor window grid must be a split.' })
    let winGroups = 0
    walk(win.root, 0, () => { winGroups++ })
    if (winGroups < 1) context.addIssue({ code: 'custom', message: 'An editor window must hold at least one group.' })
    if (winGroups > editorGroupLimits.groups) context.addIssue({ code: 'custom', message: 'There are too many editor groups in a window.' })
    if (win.activeGroup !== undefined && win.activeGroup >= winGroups) context.addIssue({ code: 'custom', message: 'The active editor group in a window is missing.' })
  }
  if (mainGroups === 0 && !(layout.windows?.length)) context.addIssue({ code: 'custom', message: 'The editor layout holds no groups.' })
  if (totalGroups > editorGroupLimits.maxTotalGroups) context.addIssue({ code: 'custom', message: 'There are too many editor groups.' })
  if (layout.activeGroup !== undefined && layout.activeGroup >= totalGroups) context.addIssue({ code: 'custom', message: 'The active editor group is missing.' })
})

/** The documents a layout places, by place, in group order (main grid, legacy floating, then OS query windows). */
export function layoutViews(layout: EditorGroupsLayout): number[] {
  const views: number[] = []
  const walk = (node: EditorGroupNode) => { if (node.type === 'leaf') views.push(...node.views); else node.children.forEach(walk) }
  walk(layout.root)
  for (const floating of layout.floating ?? []) walk(floating.root)
  for (const win of layout.windows ?? []) walk(win.root)
  return views
}

/**
 * The layout with every document moved to `map(place)`, or dropped where it gives undefined (a tab that was not kept, a
 * file that is gone). Groups left empty go, splits left with one child give way to it, OS query windows left empty go,
 * and active groups follow their groups (or fall back to 0 when their group went). Undefined when no group is left.
 */
export function remapEditorGroups(layout: EditorGroupsLayout, map: (place: number) => number | undefined): EditorGroupsLayout | undefined {
  let index = 0, active: number | undefined, kept = 0
  const flip = (value: EditorGroupOrientation): EditorGroupOrientation => value === 'HORIZONTAL' ? 'VERTICAL' : 'HORIZONTAL'
  const sized = (value: EditorGroupNode, size: number | undefined): EditorGroupNode => size === undefined ? value : { ...value, size }
  const remapTree = (
    rootNode: EditorGroupNode,
    onLeaf?: (origIndex: number, keptIndex: number) => void
  ): EditorGroupNode[] => {
    let localOrig = 0, localKept = 0
    // A split's children; a split left with one split inside gives way to that split's children, which run the same way
    // as its own siblings (Dockview alternates the direction at each depth).
    const children = (value: Extract<EditorGroupNode, { type: 'branch' }>): EditorGroupNode[] => value.children.flatMap(child => {
      const next = node(child)
      if (!next) return []
      if (next.type === 'branch' && next.children.length === 1 && next.children[0].type === 'branch') return next.children[0].children
      return [next]
    })
    const node = (value: EditorGroupNode): EditorGroupNode | undefined => {
      if (value.type === 'leaf') {
        const wasGlobal = index++, wasLocal = localOrig++
        const views = value.views.map(map).filter((view): view is number => view !== undefined)
        if (!views.length) return undefined
        if (wasGlobal === layout.activeGroup) active = kept
        onLeaf?.(wasLocal, localKept)
        kept++
        localKept++
        const shown = value.active === undefined ? undefined : map(value.active)
        return { type: 'leaf', views, ...shown !== undefined && views.includes(shown) ? { active: shown } : {}, ...value.size !== undefined ? { size: value.size } : {}, ...value.tabRows ? { tabRows: value.tabRows } : {} }
      }
      const list = children(value)
      if (list.length === 0) return undefined
      // One group left in a split: the group takes the split's place. One split left is spliced by the parent above.
      if (list.length === 1 && list[0].type === 'leaf') return sized(list[0], value.size)
      return { type: 'branch', children: list, ...value.size !== undefined ? { size: value.size } : {} }
    }
    return rootNode.type === 'branch' ? children(rootNode) : [node(rootNode)].filter((item): item is EditorGroupNode => !!item)
  }

  // The main grid's root stays a split; one split inside it becomes the root, turned the other way.
  let orientation = layout.orientation
  let rootChildren = remapTree(layout.root)
  for (const item of layout.floating ?? []) {
    // Strip root size so a collapsed floating group does not inherit the floating window's box size.
    const source: EditorGroupNode = item.root.type === 'branch'
      ? { type: 'branch', children: item.root.children }
      : { type: 'leaf', views: item.root.views, ...item.root.active !== undefined ? { active: item.root.active } : {}, ...item.root.tabRows ? { tabRows: item.root.tabRows } : {} }
    const remapped = remapTree(source)
    if (!remapped.length) continue
    if (remapped.length === 1 && remapped[0].type === 'leaf') { rootChildren.push(remapped[0]); continue }
    let branch: Extract<EditorGroupNode, { type: 'branch' }> = { type: 'branch', children: remapped }
    let itemOrientation = item.orientation ?? 'HORIZONTAL'
    while (branch.children.length === 1 && branch.children[0].type === 'branch') {
      branch = branch.children[0]
      itemOrientation = flip(itemOrientation)
    }
    if (itemOrientation === orientation) rootChildren.push(...branch.children)
    else rootChildren.push(branch)
  }
  while (rootChildren.length === 1 && rootChildren[0].type === 'branch') {
    rootChildren = [...rootChildren[0].children]
    orientation = flip(orientation)
  }
  const keptWindows: EditorPopoutWindow[] = []
  for (const win of layout.windows ?? []) {
    let winActive: number | undefined
    let winOrientation = win.orientation
    let winChildren = remapTree(win.root, (origIdx, keptIdx) => {
      if (origIdx === win.activeGroup) winActive = keptIdx
    })
    while (winChildren.length === 1 && winChildren[0].type === 'branch') {
      winChildren = [...winChildren[0].children]
      winOrientation = flip(winOrientation)
    }
    if (!winChildren.length) continue
    keptWindows.push({
      id: win.id,
      root: { type: 'branch', children: winChildren },
      orientation: winOrientation,
      width: win.width,
      height: win.height,
      activeGroup: winActive ?? 0,
      bounds: win.bounds
    })
  }
  const root: EditorGroupNode = { type: 'branch', children: rootChildren }
  if (!kept) return undefined
  const fallbackActive = rootChildren.length === 0 && keptWindows.length > 0 ? (keptWindows[0].activeGroup ?? 0) : 0
  return {
    root,
    orientation,
    width: layout.width,
    height: layout.height,
    ...keptWindows.length ? { windows: keptWindows } : {},
    activeGroup: active ?? fallbackActive
  }
}

type DockGrid = SerializedDockview['grid']
type DockNode = DockGrid['root']
interface DockGroup { id: string; views: string[]; activeView?: string }
const isLeaf = (node: DockNode): node is DockNode & { type: 'leaf'; data: DockGroup } => node.type === 'leaf'
const cleanSize = (size: number | undefined): number | undefined => typeof size === 'number' && Number.isFinite(size) && size >= 0 ? Math.min(32_000, size) : undefined
const countLeaves = (node: EditorGroupNode): number => node.type === 'leaf' ? 1 : node.children.reduce((sum, child) => sum + countLeaves(child), 0)

/**
 * Dockview's layout of the editor groups as hot exit keeps it: each panel by `place(id)`, panels it gives undefined for
 * (a table designer, a tab past hot exit's caps) left out, and with them groups that held nothing else. Undefined when
 * no group holds a kept document.
 */
export function captureEditorGroups(json: SerializedDockview, place: (id: string) => number | undefined, tabRows?: (group: string) => EditorTabRows): EditorGroupsLayout | undefined {
  let index = 0, activeGroup: number | undefined
  const group = (data: DockGroup, rawSize?: number): EditorGroupNode => {
    if (data.id === json.activeGroup) activeGroup = index
    index++
    const views = data.views.map(place).filter((view): view is number => view !== undefined)
    const active = data.activeView === undefined ? undefined : place(data.activeView)
    const rows = tabRows?.(data.id)
    const size = cleanSize(rawSize)
    return { type: 'leaf', views, ...active !== undefined ? { active } : {}, ...size !== undefined ? { size } : {}, ...rows && (rows.pinned !== 1 || rows.unpinned !== 1) ? { tabRows: rows } : {} }
  }
  const node = (value: DockNode): EditorGroupNode => {
    if (isLeaf(value)) return group(value.data, value.size)
    const size = cleanSize(value.size)
    return { type: 'branch', children: (value.data as DockNode[]).map(node), ...size !== undefined ? { size } : {} }
  }
  const root = node(json.grid.root)
  const captured: EditorGroupsLayout = {
    root,
    orientation: json.grid.orientation === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL',
    width: cleanSize(json.grid.width) ?? 0,
    height: cleanSize(json.grid.height) ?? 0,
    ...activeGroup !== undefined ? { activeGroup } : {}
  }
  // Pruned through the same rules as a remap, so empty groups go.
  return remapEditorGroups(captured, view => view)
}

/** Result of restoring a multi-window editor-groups layout: Main Window's Dockview JSON (if non-empty) plus each OS query window. */
export interface RestoredEditorWindow {
  readonly id: string
  readonly json: SerializedDockview
  readonly bounds: EditorPopoutBounds
  readonly documents: readonly string[]
  readonly active?: string
}
export interface RestoredEditorLayout {
  readonly main?: SerializedDockview
  readonly windows: readonly RestoredEditorWindow[]
  readonly activeWindowId?: string
  readonly activeDocumentId?: string
}

function buildDockviewJson<P extends { id: string }>(
  rootNode: EditorGroupNode,
  gridOrientation: EditorGroupOrientation,
  gridWidth: number,
  gridHeight: number,
  activeGroupIndex: number | undefined,
  ids: ReadonlyMap<number, string>,
  panel: (id: string) => P,
  tabRows?: (group: string, rows: EditorTabRows) => void
): { readonly json: SerializedDockview; readonly documents: string[]; readonly active?: string; readonly leafCount: number; readonly leafActives: (string | undefined)[] } | undefined {
  let index = 0, activeGroup: string | undefined
  const panels: Record<string, P> = {}
  const documents: string[] = []
  const leafActives: (string | undefined)[] = []
  let activeDocument: string | undefined
  const group = (value: Extract<EditorGroupNode, { type: 'leaf' }>): DockGroup => {
    const groupId = 'g' + (index + 1)
    tabRows?.(groupId, value.tabRows ?? { pinned: 1, unpinned: 1 })
    const views = value.views.map(view => ids.get(view)!)
    for (const view of views) {
      panels[view] = panel(view)
      documents.push(view)
    }
    const activeView = value.active !== undefined ? ids.get(value.active) : undefined
    leafActives.push(activeView ?? views[0])
    if (index === activeGroupIndex) {
      activeGroup = groupId
      activeDocument = activeView ?? views[0]
    }
    index++
    return { id: groupId, views, ...activeView !== undefined ? { activeView } : {} }
  }
  const positive = (value: number | undefined): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  const childSizes = (children: readonly EditorGroupNode[], splitSize: number): number[] => {
    const explicit = children.map(child => positive(child.size))
    const unsized = explicit.filter(size => size === undefined).length
    if (!unsized) return explicit as number[]
    const used = explicit.reduce<number>((sum, size) => sum + (size ?? 0), 0)
    const remaining = splitSize - used
    const budget = remaining >= unsized ? remaining : Math.max(unsized, Math.round(splitSize / children.length) * unsized)
    const base = Math.floor(budget / unsized), extra = budget - base * unsized
    let nth = 0
    return explicit.map(size => size ?? (nth++ < extra ? base + 1 : base))
  }
  const branch = (value: Extract<EditorGroupNode, { type: 'branch' }>, splitSize: number, orthoSize: number): DockNode => {
    const sizes = childSizes(value.children, splitSize)
    const data = value.children.map((child, i) => child.type === 'leaf'
      ? { type: 'leaf', data: group(child), size: sizes[i] } as DockNode
      : branch(child, orthoSize, sizes[i]))
    return { type: 'branch', data, size: orthoSize } as DockNode
  }
  if (rootNode.type === 'branch' && rootNode.children.length === 0) return undefined
  const width = positive(gridWidth) ?? 800, height = positive(gridHeight) ?? 600
  const rootOrthoSize = gridOrientation === 'VERTICAL' ? width : height
  const rootSplitSize = gridOrientation === 'VERTICAL' ? height : width
  const root = rootNode.type === 'branch'
    ? branch(rootNode, rootSplitSize, rootOrthoSize)
    : { type: 'leaf', data: group(rootNode), size: rootSplitSize } as DockNode
  if (!index) return undefined
  return {
    json: { grid: { root, width, height, orientation: gridOrientation }, panels, activeGroup: activeGroup ?? 'g1' } as unknown as SerializedDockview,
    documents,
    active: activeDocument ?? leafActives[0],
    leafCount: index,
    leafActives
  }
}

/**
 * The Dockview layout for kept groups in the main grid: each place's document by `id(place)` (places it gives undefined for
 * are left out) and each document's panel as `panel` describes it. Undefined when no main group is left.
 */
export function restoreEditorGroups<P extends { id: string }>(layout: EditorGroupsLayout, id: (place: number) => string | undefined, panel: (id: string) => P, tabRows?: (group: string, rows: EditorTabRows) => void): SerializedDockview | undefined {
  const ids = new Map<number, string>()
  for (const view of layoutViews(layout)) { const value = id(view); if (value !== undefined) ids.set(view, value) }
  const pruned = remapEditorGroups(layout, view => ids.has(view) ? view : undefined)
  if (!pruned) return undefined
  return buildDockviewJson(pruned.root, pruned.orientation, pruned.width, pruned.height, pruned.activeGroup, ids, panel, tabRows)?.json
}

/**
 * Restores a full multi-window editor-groups layout: Main Window's Dockview JSON (omitted when all kept documents are in OS
 * query popout windows) plus each OS query popout window's Dockview JSON, bounds, and tab-row preferences.
 */
export function restoreEditorLayout<P extends { id: string }>(
  layout: EditorGroupsLayout,
  id: (place: number) => string | undefined,
  panel: (id: string) => P,
  tabRows?: (windowId: string | undefined, group: string, rows: EditorTabRows) => void
): RestoredEditorLayout | undefined {
  const ids = new Map<number, string>()
  for (const view of layoutViews(layout)) { const value = id(view); if (value !== undefined) ids.set(view, value) }
  const pruned = remapEditorGroups(layout, view => ids.has(view) ? view : undefined)
  if (!pruned) return undefined
  const mainBuilt = buildDockviewJson(
    pruned.root,
    pruned.orientation,
    pruned.width,
    pruned.height,
    pruned.activeGroup,
    ids,
    panel,
    tabRows ? (group, rows) => tabRows(undefined, group, rows) : undefined
  )
  let offset = mainBuilt?.leafCount ?? 0
  let activeWindowId: string | undefined
  let activeDocumentId: string | undefined
  if (mainBuilt && pruned.activeGroup !== undefined && pruned.activeGroup < mainBuilt.leafCount) {
    activeDocumentId = mainBuilt.leafActives[pruned.activeGroup]
  }
  const windows: RestoredEditorWindow[] = []
  for (const win of pruned.windows ?? []) {
    const winLeafCount = countLeaves(win.root)
    const activeInThisWin = pruned.activeGroup !== undefined && pruned.activeGroup >= offset && pruned.activeGroup < offset + winLeafCount
      ? pruned.activeGroup - offset
      : undefined
    const built = buildDockviewJson(
      win.root,
      win.orientation,
      win.width,
      win.height,
      activeInThisWin ?? win.activeGroup,
      ids,
      panel,
      tabRows ? (group, rows) => tabRows(win.id, group, rows) : undefined
    )
    if (!built) continue
    if (activeInThisWin !== undefined) {
      activeWindowId = win.id
      activeDocumentId = built.active
    }
    offset += built.leafCount
    windows.push({
      id: win.id,
      json: built.json,
      bounds: win.bounds,
      documents: built.documents,
      active: built.active
    })
  }
  if (!mainBuilt && !windows.length) return undefined
  return {
    ...mainBuilt ? { main: mainBuilt.json } : {},
    windows,
    ...activeWindowId ? { activeWindowId } : {},
    ...activeDocumentId ? { activeDocumentId } : {}
  }
}
