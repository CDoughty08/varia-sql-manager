// The Object Explorer tree as rows: flattening, windowing, keyboard navigation, type-ahead and the `*` plan. Pure
// functions over the node table, so they run (and are measured) in Node.
import type { ExplorerErrorCode } from '../../../shared/contracts'
import type { ConnectionLifecycle } from '../../../shared/connection-targets'
import type { ServerNameParts } from '../../../shared/server-name.ts'
import { explorerLimits, folderSpecs, kindSpecs, type ExplorerIcon, type FolderId, type NodeKind, type NodeStatus, type NodeSubtype } from '../../../shared/explorer/catalog.ts'
import type { ExplorerNodeRef } from '../../../shared/explorer/refs.ts'
import type { DatabaseRuntime } from '../../../shared/explorer/status.ts'

export type LoadState = 'none' | 'loading' | 'loaded' | 'error'
export type MoreState = 'none' | 'auto' | 'stopped' | 'capped' | 'paused' | 'error'
/** A failed load: the backend's error value, or a request that failed before reaching it. */
export interface NodeError {
  readonly code: ExplorerErrorCode | 'REQUEST_FAILED'
  readonly message: string
  readonly retryable: boolean
  readonly action?: 'retry' | 'refreshParent' | 'removePin'
}

/**
 * One node of the tree. ExplorerService owns and mutates it, bumping `rev` whenever something a row shows changes, so
 * rows memoized on `rev` skip work.
 */
export interface TreeNode {
  readonly id: number
  /** 0 for a top-level node (an ungrouped server or a Connection Folder header). */
  parent: number
  /** The current backend handle; a reconnect replaces it only after discarding the previous handle's children. */
  connectionId: string
  /** A retained server's durable identity, independent of its backend handle. */
  targetId?: string
  /** The target registry's lifecycle, projected on server rows for progress and recovery text. */
  connectionLifecycle?: ConnectionLifecycle
  readonly ref: ExplorerNodeRef
  readonly kind: NodeKind | 'folder'
  readonly folder: FolderId | undefined
  level: number
  label: string
  /** `label` in lower case, for type-ahead. */
  lower: string
  sublabel: string | undefined
  detail: string | undefined
  icon: ExplorerIcon
  subtype: NodeSubtype | undefined
  status: NodeStatus | undefined
  jobId?: string
  /** A job row's category from its listing. */
  jobCategory?: string
  created: string | undefined
  hasChildren: boolean
  expanded: boolean
  /** In order; references rather than ids, so flattening and type-ahead need no table lookups. */
  children: TreeNode[] | undefined
  /** How many children are static folders (they survive a filter change). */
  staticCount: number
  /** The first page's count of every child (snapshot; it can drift). */
  total: number | undefined
  cursor: string | undefined
  /** `none` needs its first page (children, if any, are from before a refresh or filter change). */
  load: LoadState
  more: MoreState
  /** The failed first page (`load: 'error'`) or next page (`more: 'error'`). */
  error: NodeError | undefined
  /** A server whose connection failed while loading (cleared by the next successful load). */
  connectionError: NodeError | undefined
  /** A folder with a filter. */
  filtered: boolean
  /** A server without a live connection, including intentional disconnect and backend loss. */
  lost: boolean
  /** The first page took longer than the loading-row delay. */
  showLoading: boolean
  /** Taken out of the tree (refreshed, filtered, evicted or removed) and waiting to be deleted. */
  detached?: boolean
  generation: number
  rev: number
  lastUsed: number
  /** Nodes below this one that are in the tree. */
  descendants: number
  /** What a server row shows after its name ("16.0 · sa"); `sublabel` keeps SSMS's full text for its name and tooltip. */
  brief?: string
  /** Which SQL Server login or database this row represents, even while disconnected. */
  sqlIdentity?: string
  /** A server's own name in the parts its row shows apart; undefined where the label is a custom name. */
  serverName?: ServerNameParts
  /** When the first page of the children shown now arrived (epoch ms). */
  updatedAt?: number
  /** When a refresh that kept the old children failed (epoch ms); cleared by the next first page. */
  staleSince?: number
  /** A database row's runtime state as its listing read it, and when that row (or a job row, for its live enabled state) arrived (epoch ms). */
  database?: DatabaseRuntime
  listedAt?: number
  /** A login denied CONNECT SQL, as its listing read it (with `status` 'disabled' when it is disabled too). */
  connectDenied?: boolean
  /** A BigQuery project row's role: billing project, persisted starred project, or session-only. */
  bigQueryProjectRole?: 'billing' | 'starred' | 'session'
  /** Synthetic local folder nodes: per-server Pinned or Connection Folder root headers. */
  syntheticKind?: 'pinnedFolder' | 'connectionFolder'
  /** True when this node is a pinned object entry rendered inside Pinned. */
  pinnedItem?: true
  /** True when this node lives inside Pinned (either a pinned entry or a descendant expanded beneath one). */
  underPinned?: true
  /** Durable connection-free object path key (`pinObjectPathKey`) for a `pinnedItem` row. */
  pinKey?: string
  /** Durable Connection Folder id for a `connectionFolder` header node. */
  connectionFolderId?: string
  /** Live connected server count for a `connectionFolder` header node. */
  connectionFolderLiveCount?: number
  /** Every connection of a `connectionFolder` header node, with the saved ones that have no server in the tree (`total` counts its rows). */
  connectionFolderTotal?: number
  note?: NodeNote
}
/** Whether a tree node is a server root (whether top-level or grouped inside a Connection Folder). */
export const isServerRoot = (node: Pick<TreeNode, 'kind'>): boolean => node.kind === 'server'
export interface NodeTable { get(id: number): TreeNode | undefined }
/** What another service says about a node (the SSIS live tree: why it stopped updating), kept across reconciles. */
export interface NodeNote {
  /** Shown after the sublabel, in parentheses. */
  readonly label: string
  /** The tooltip's and the accessible description's sentence. */
  readonly sentence: string
}

/** Rows that are not nodes: their id is −(owner id · 8 + kind). */
export const RowKind = { Node: 0, Loading: 1, Error: 2, More: 3, Stopped: 4, Capped: 5, Paused: 6, MoreError: 7 } as const
export type RowKind = typeof RowKind[keyof typeof RowKind]
export const syntheticId = (owner: number, kind: RowKind): number => -(owner * 8 + kind)
/** The node a row is, or belongs to. */
export const rowOwner = (id: number): number => id < 0 ? Math.floor(-id / 8) : id
export const rowKindOf = (id: number): RowKind => id < 0 ? (-id % 8) as RowKind : RowKind.Node

/** The visible rows in order. `posinset` and `setsize` count real children only; synthetic rows have 0. */
export interface VisibleRows {
  readonly count: number
  readonly ids: Int32Array
  readonly kinds: Uint8Array
  readonly levels: Uint8Array
  readonly posinset: Int32Array
  readonly setsize: Int32Array
  /** Each row's node; undefined for synthetic rows. */
  readonly nodes: readonly (TreeNode | undefined)[]
}
export const emptyRows: VisibleRows = { count: 0, ids: new Int32Array(0), kinds: new Uint8Array(0), levels: new Uint8Array(0), posinset: new Int32Array(0), setsize: new Int32Array(0), nodes: [] }

class RowBuilder {
  count = 0
  ids: Int32Array; kinds: Uint8Array; levels: Uint8Array; posinset: Int32Array; setsize: Int32Array
  readonly nodes: (TreeNode | undefined)[] = []
  constructor(capacity: number) {
    this.ids = new Int32Array(capacity); this.kinds = new Uint8Array(capacity); this.levels = new Uint8Array(capacity)
    this.posinset = new Int32Array(capacity); this.setsize = new Int32Array(capacity)
  }
  push(id: number, kind: RowKind, level: number, posinset: number, setsize: number, node: TreeNode | undefined): void {
    if (this.count === this.ids.length) this.grow()
    const index = this.count++
    this.ids[index] = id; this.kinds[index] = kind; this.levels[index] = level; this.posinset[index] = posinset; this.setsize[index] = setsize
    this.nodes.push(node)
  }
  private grow(): void {
    const capacity = this.ids.length * 2
    const copy = <T extends Int32Array | Uint8Array>(from: T, to: T) => { to.set(from); return to }
    this.ids = copy(this.ids, new Int32Array(capacity)); this.kinds = copy(this.kinds, new Uint8Array(capacity)); this.levels = copy(this.levels, new Uint8Array(capacity))
    this.posinset = copy(this.posinset, new Int32Array(capacity)); this.setsize = copy(this.setsize, new Int32Array(capacity))
  }
  rows(): VisibleRows {
    const n = this.count
    return { count: n, ids: this.ids.subarray(0, n), kinds: this.kinds.subarray(0, n), levels: this.levels.subarray(0, n), posinset: this.posinset.subarray(0, n), setsize: this.setsize.subarray(0, n), nodes: this.nodes }
  }
}


/** The row after an expanded node's children, if any. */
export function tailRow(node: TreeNode): RowKind | undefined {
  switch (node.more) {
    case 'auto': return node.cursor === undefined ? undefined : RowKind.More
    case 'stopped': return RowKind.Stopped
    case 'capped': return RowKind.Capped
    case 'paused': return RowKind.Paused
    case 'error': return RowKind.MoreError
    default: return undefined
  }
}

/**
 * Pre-order over expanded nodes, O(visible rows). An expanded node shows its load error first (old rows stay below it
 * after a failed refresh), or "Loading…" while its first page is late, then its children, then a progress, stopped,
 * capped, paused or page-error row.
 */
export function flatten(nodes: NodeTable, roots: readonly number[], capacityHint = 256): VisibleRows {
  const out = new RowBuilder(Math.max(64, capacityHint))
  const visit = (node: TreeNode, posinset: number, setsize: number) => {
    out.push(node.id, RowKind.Node, node.level, posinset, setsize, node)
    if (!node.expanded) return
    const level = node.level + 1, children = node.children
    if (node.load === 'error') out.push(syntheticId(node.id, RowKind.Error), RowKind.Error, level, 0, 0, undefined)
    else if (node.showLoading && !children?.length) out.push(syntheticId(node.id, RowKind.Loading), RowKind.Loading, level, 0, 0, undefined)
    if (children) {
      const size = Math.max(node.total ?? 0, children.length)
      for (let index = 0; index < children.length; index++) {
        const child = children[index]
        // Most children are collapsed leaves: no call for them.
        if (child.expanded) visit(child, index + 1, size)
        else out.push(child.id, RowKind.Node, child.level, index + 1, size, child)
      }
    }
    const tail = tailRow(node)
    if (tail !== undefined) out.push(syntheticId(node.id, tail), tail, level, 0, 0, undefined)
  }
  for (let index = 0; index < roots.length; index++) {
    const root = nodes.get(roots[index])
    if (root) visit(root, index + 1, roots.length)
  }
  return out.rows()
}

/**
 * Where rows sit: every row is `rowHeight` tall except servers (rows at level 1), which are `serverRowHeight`. Servers
 * are few, so a row's offset is its index times the row height plus the extra height of the servers above it.
 */
export interface RowLayout {
  readonly count: number
  readonly serverIndices: readonly number[]
  /** The height of every row together: the spacer's. */
  readonly total: number
  top(index: number): number
  height(index: number): number
  /** The row at `offset` px from the top, clamped to the rows. */
  indexAt(offset: number): number
}
export function rowLayout(
  rows: Pick<VisibleRows, 'count' | 'levels'> & { readonly nodes?: VisibleRows['nodes'] },
  rowHeight: number = explorerLimits.rowHeight,
  serverRowHeight: number = explorerLimits.serverRowHeight
): RowLayout {
  const servers: number[] = [], extra = serverRowHeight - rowHeight
  const isServer = (index: number) => rows.nodes ? rows.nodes[index]?.kind === 'server' : rows.levels[index] === 1
  for (let index = 0; index < rows.count; index++) if (isServer(index)) servers.push(index)
  /** How many servers sit above row `index`. */
  const above = (index: number) => {
    let low = 0, high = servers.length
    while (low < high) { const middle = (low + high) >> 1; if (servers[middle] < index) low = middle + 1; else high = middle }
    return low
  }
  const top = (index: number) => index * rowHeight + above(index) * extra
  return {
    count: rows.count,
    serverIndices: servers,
    total: rows.count * rowHeight + servers.length * extra,
    top,
    height: index => isServer(index) ? serverRowHeight : rowHeight,
    indexAt(offset: number) {
      let low = 0, high = Math.max(0, rows.count - 1)
      while (low < high) { const middle = (low + high + 1) >> 1; if (top(middle) <= offset) low = middle; else high = middle - 1 }
      return low
    }
  }
}

/**
 * The hairlines of the server band in row `index`, as its data-lines: one above every server, and one below unless the next
 * row is a server, whose own line is there. The first row lies under the pane's line (`pane`).
 */
export function serverLines(rows: Pick<VisibleRows, 'nodes'>, index: number): string {
  return [index === 0 ? 'pane' : 'above', rows.nodes[index + 1]?.kind === 'server' ? '' : 'below'].filter(Boolean).join(' ')
}

const pinnedOverflowHeight = explorerLimits.rowHeight

export interface PinnedBand {
  readonly headers: readonly number[]
  /** Header offsets within the overlay, including a header sliding into or out of a full stack. */
  readonly offsets: readonly number[]
  readonly overflow: readonly number[]
  readonly overflowHeight: number
  readonly height: number
}
/**
 * The hairlines (serverLines) of a pinned band's header `at`. Above the tree, the first lies under the pane's line, or draws its
 * own under the overflow row (which then has none); below the tree, the last lies over the overflow row's or the footer's.
 */
export function pinnedServerLines(edge: 'top' | 'bottom', { headers, overflow }: Pick<PinnedBand, 'headers' | 'overflow'>, at: number): string {
  if (edge === 'bottom') return 'above'
  return [at > 0 || overflow.length ? 'above' : 'pane', at === headers.length - 1 ? 'below' : ''].filter(Boolean).join(' ')
}
const emptyBand: PinnedBand = { headers: [], offsets: [], overflow: [], overflowHeight: 0, height: 0 }

/** Overlays leave the native scroll viewport unchanged. Both edges find the nearest headers in scroll order. */
export function pinnedServerBands(layout: RowLayout, scrollTop: number, viewport: number, topLimit: number, bottomLimit: number) {
  const { serverIndices: servers } = layout, headerHeight = explorerLimits.serverRowHeight
  // Even a very short pane must leave enough unobscured space to reveal a whole server row.
  const edges = Number(topLimit > 0) + Number(bottomLimit > 0)
  const budget = Math.max(0, Math.min(Math.floor(viewport / (edges + 1)), Math.floor((viewport - headerHeight) / Math.max(1, edges))))
  const fit = (count: number, limit: number) => {
    if (!limit || budget < pinnedOverflowHeight) return { shown: 0, height: 0 }
    const slots = Math.min(limit, Math.floor(budget / headerHeight))
    // Reserve an overflow row only when this set of servers could need one. Keep the height monotone as count grows.
    const shown = Math.min(count, servers.length <= slots ? slots : Math.floor((budget - pinnedOverflowHeight) / headerHeight), limit)
    return { shown, height: shown * headerHeight + (count > shown ? pinnedOverflowHeight : 0) }
  }

  const edge = (indices: readonly number[], distance: (index: number) => number, limit: number, wholeHeaders = false): PinnedBand => {
    if (!limit || budget < pinnedOverflowHeight) return emptyBand
    let count = 0
    while (count < indices.length && distance(indices[count]) < fit(count, limit).height) count++
    if (!count) return emptyBand
    const next = fit(count, limit), previous = fit(count - 1, limit)
    const overflow = indices.slice(0, count - next.shown)
    if (!next.shown) {
      const height = Math.min(pinnedOverflowHeight, Math.max(0, -distance(indices[0])))
      return { headers: [], offsets: [], overflow, overflowHeight: height, height }
    }
    const incoming = distance(indices[count - 1]), travel = previous.height - (next.height - headerHeight)
    // When the top stack rolls over, the incoming header pushes its predecessors towards the overflow row at scroll
    // speed. Keep the outgoing header until it is completely covered, rather than replacing the entire stack at once.
    if (!wholeHeaders && previous.shown && travel > 0 && incoming > next.height - headerHeight) {
      const moved = previous.height - incoming, start = previous.height - previous.shown * headerHeight
      const headers = indices.slice(count - 1 - previous.shown, count)
      const offsets = headers.map((_, index) => start + index * headerHeight - moved)
      const overflowHeight = previous.height > previous.shown * headerHeight ? pinnedOverflowHeight : pinnedOverflowHeight * moved / travel
      return { headers, offsets, overflow, overflowHeight, height: incoming + headerHeight }
    }
    const headers = indices.slice(count - next.shown, count), overflowHeight = overflow.length ? pinnedOverflowHeight : 0
    return { headers, offsets: headers.map((_, index) => overflowHeight + index * headerHeight), overflow, overflowHeight, height: next.height }
  }
  const top = edge(servers, index => layout.top(index) - scrollTop, topLimit)
  // Bottom shortcuts keep whole slots above the overflow row, including when scrolling stops mid-rollover. Sliding
  // an outgoing header here would grow the band past its limit and leave a sliver of a third server above the menu.
  const lower = edge([...servers].reverse(), index => scrollTop + viewport - layout.top(index) - headerHeight, bottomLimit, true)
  const bottom: PinnedBand = { ...lower, headers: [...lower.headers].reverse(), offsets: [...lower.offsets].reverse().map(offset => lower.height - offset - headerHeight), overflow: [...lower.overflow].reverse() }
  const current = top.headers.at(-1) ?? top.overflow.at(-1)
  return { top, bottom, current, height: Math.max(0, viewport - top.height - bottom.height) }
}

/** Reveal a real row in the unobscured part of a fixed viewport, including the bands at the destination. */
export function revealPinnedScroll(layout: RowLayout, index: number, scrollTop: number, viewport: number, topLimit: number, bottomLimit: number, alignTop = false): number | undefined {
  if (index < 0 || index >= layout.count || viewport <= 0) return undefined
  const top = layout.top(index), bottom = top + layout.height(index)
  const bands = pinnedServerBands(layout, scrollTop, viewport, topLimit, bottomLimit)
  if (top >= scrollTop + bands.top.height && bottom <= scrollTop + viewport - bands.bottom.height) return undefined
  // Visible edges are monotone even while headers push through a full stack. Find their boundary without iterating
  // between band configurations, which can oscillate when the target row is itself a server header.
  let low = 0, high = Math.max(0, layout.total - viewport)
  const above = alignTop || top < scrollTop + bands.top.height
  while (low < high) {
    const middle = above ? Math.ceil((low + high) / 2) : Math.floor((low + high) / 2)
    const at = pinnedServerBands(layout, middle, viewport, topLimit, bottomLimit)
    if (above ? middle + at.top.height <= top : middle + viewport - at.bottom.height < bottom) low = middle + (above ? 0 : 1)
    else high = middle - (above ? 1 : 0)
  }
  return low === scrollTop ? undefined : low
}

/**
 * After an expand: the scroll offset that shows as many of row `parent`'s rows (through `last`) as fit without moving
 * `parent` under the top overlays, or undefined when nothing needs to move. It only scrolls down: an expanded row's
 * children are below it.
 */
export function revealChildrenScroll(layout: RowLayout, parent: number, last: number, scrollTop: number, viewport: number, topLimit: number, bottomLimit: number): number | undefined {
  if (parent < 0 || last <= parent || last >= layout.count || viewport <= 0) return undefined
  const toLast = revealPinnedScroll(layout, last, scrollTop, viewport, topLimit, bottomLimit)
  if (toLast === undefined || toLast <= scrollTop) return undefined
  // The offset that puts the parent just under the top overlays, worked out as if it were out of view.
  const parentFirst = revealPinnedScroll(layout, parent, Number.MAX_SAFE_INTEGER, viewport, topLimit, bottomLimit, true) ?? toLast
  const destination = Math.min(toLast, parentFirst)
  return destination > scrollTop ? destination : undefined
}

/** The last row below row `index` (its expanded subtree), or `index` itself when nothing is below it. */
export function lastDescendant(rows: VisibleRows, index: number): number {
  let last = index
  while (last + 1 < rows.count && rows.levels[last + 1] > rows.levels[index]) last++
  return last
}

/**
 * The Connection Folder row whose shown rows end at row `index` (its header when collapsed or empty, else its last
 * server or that server's last open row), or −1. A server dropped below that row goes last in the folder; a folder, after it.
 */
export function connectionFolderEndingAt(rows: VisibleRows, index: number): number {
  if (index < 0 || index >= rows.count) return -1
  let top = index
  while (top > 0 && rows.levels[top] > 1) top--
  return rows.nodes[top]?.syntheticKind === 'connectionFolder' && lastDescendant(rows, top) === index ? top : -1
}
/** The last Connection Folder row, or −1: the ungrouped servers follow the folders, so a folder dropped among them goes after it. */
export function lastConnectionFolderRow(rows: VisibleRows): number {
  for (let index = rows.count - 1; index >= 0; index--) if (rows.levels[index] <= 1 && rows.nodes[index]?.syntheticKind === 'connectionFolder') return index
  return -1
}

/** Row `index` shows what its expand listed below it: a child or its error row, not the Loading row (or nothing) of rows rendered before its page. */
export function childrenShown(rows: VisibleRows, index: number): boolean {
  return index >= 0 && index + 1 < rows.count && rows.levels[index + 1] > rows.levels[index] && rows.kinds[index + 1] !== RowKind.Loading
}

/** The rows to render, `[first, end)`: the viewport plus `overscan` rows on each side. */
export function computeWindow(scrollTop: number, viewport: number, count: number, rowHeight: number = explorerLimits.rowHeight, overscan: number = explorerLimits.overscan): [number, number] {
  if (count <= 0 || rowHeight <= 0) return [0, 0]
  const top = Math.max(0, scrollTop), height = Math.max(0, viewport)
  const first = Math.min(count, Math.max(0, Math.floor(top / rowHeight) - overscan))
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + overscan)
  return [first, Math.max(first, end)]
}
/** The scroll offset that brings row `index` into a `viewport` px view scrolled to `scrollTop`, or undefined when it shows. */
export function revealScroll(layout: RowLayout, index: number, scrollTop: number, viewport: number): number | undefined {
  if (index < 0 || index >= layout.count) return undefined
  const top = layout.top(index), bottom = top + layout.height(index)
  if (top < scrollTop) return top
  if (bottom > scrollTop + viewport) return bottom - viewport
  return undefined
}
/** `computeWindow` over a layout whose rows differ in height. */
export function layoutWindow(scrollTop: number, viewport: number, layout: RowLayout, overscan: number = explorerLimits.overscan): [number, number] {
  if (layout.count <= 0) return [0, 0]
  const top = Math.max(0, scrollTop), bottom = top + Math.max(0, viewport)
  if (top >= layout.total) return [layout.count, layout.count]
  const first = Math.max(0, layout.indexAt(top) - overscan)
  return [first, Math.min(layout.count, layout.indexAt(Math.max(top, bottom - 1)) + 1 + overscan)]
}
/** The window's row indices plus the selected row, which is always rendered so `aria-activedescendant` resolves. */
export function renderedIndices([first, end]: readonly [number, number], selected: number): number[] {
  const indices: number[] = []
  if (selected >= 0 && selected < first) indices.push(selected)
  for (let index = first; index < end; index++) indices.push(index)
  if (selected >= end) indices.push(selected)
  return indices
}

/** The row index of `id`, or −1. */
export function rowIndex(rows: VisibleRows, id: number | undefined): number {
  if (id === undefined) return -1
  return rows.ids.indexOf(id)
}
/** The nearest row above `index` one level up: a node's parent, or a synthetic row's owner. */
export function parentIndex(rows: VisibleRows, index: number): number {
  const level = rows.levels[index]
  for (let row = index - 1; row >= 0; row--) if (rows.levels[row] < level) return row
  return -1
}

export type TreeKey = 'up' | 'down' | 'home' | 'end' | 'pageUp' | 'pageDown' | 'left' | 'right' | 'enter' | 'expandSiblings' | 'expand' | 'collapse'
export type TreeAction =
  | { readonly type: 'select'; readonly index: number }
  | { readonly type: 'expand' | 'collapse' | 'toggle' | 'expandSiblings'; readonly id: number }
  /** Enter on an error row: reload, or refresh the parent of an object that is gone. */
  | { readonly type: 'retry'; readonly id: number }
  /** Enter on a stopped or paused row. */
  | { readonly type: 'continue'; readonly id: number }
  /** Enter on a capped row opens Filter Settings for its folder. */
  | { readonly type: 'filter'; readonly id: number }
  /** Enter on a node that does not expand: its default action, if its kind has one (an SSIS package's Properties). */
  | { readonly type: 'activate'; readonly id: number }
  | { readonly type: 'none' }
const none: TreeAction = { type: 'none' }

/** The tree's own keys (E3), with modifiers ignored: Ctrl, Alt and Meta combinations belong to the workbench. */
export function treeKeyOf(event: { readonly key: string; readonly code?: string; readonly ctrlKey?: boolean; readonly altKey?: boolean; readonly metaKey?: boolean }): TreeKey | undefined {
  if (event.ctrlKey || event.altKey || event.metaKey) return undefined
  if (event.code === 'NumpadAdd') return 'expand'
  if (event.code === 'NumpadSubtract') return 'collapse'
  switch (event.key) {
    case 'ArrowUp': return 'up'
    case 'ArrowDown': return 'down'
    case 'ArrowLeft': return 'left'
    case 'ArrowRight': return 'right'
    case 'Home': return 'home'
    case 'End': return 'end'
    case 'PageUp': return 'pageUp'
    case 'PageDown': return 'pageDown'
    case 'Enter': return 'enter'
    case '*': return 'expandSiblings'
    default: return undefined
  }
}

const expandable = (node: TreeNode | undefined): node is TreeNode => !!node && node.hasChildren && !node.lost
/** What a key does at row `index` (−1: nothing selected). Moves never wrap. */
export function treeKey(rows: VisibleRows, index: number, key: TreeKey, pageRows: number): TreeAction {
  const last = rows.count - 1
  if (last < 0) return none
  const select = (target: number): TreeAction => ({ type: 'select', index: Math.max(0, Math.min(last, target)) })
  const page = Math.max(1, pageRows - 1)
  if (index < 0 || index > last) return key === 'end' ? select(last) : key === 'up' || key === 'down' || key === 'home' || key === 'pageUp' || key === 'pageDown' ? select(0) : none
  switch (key) {
    case 'up': return select(index - 1)
    case 'down': return select(index + 1)
    case 'home': return select(0)
    case 'end': return select(last)
    case 'pageUp': return select(index - page)
    case 'pageDown': return select(index + page)
    default: break
  }
  const id = rows.ids[index], kind = rows.kinds[index] as RowKind
  if (kind !== RowKind.Node) {
    if (key === 'left') { const parent = parentIndex(rows, index); return parent < 0 ? none : select(parent) }
    if (key !== 'enter') return none
    switch (kind) {
      case RowKind.Error: case RowKind.MoreError: return { type: 'retry', id }
      case RowKind.Stopped: case RowKind.Paused: return { type: 'continue', id: rowOwner(id) }
      case RowKind.Capped: return { type: 'filter', id: rowOwner(id) }
      default: return none
    }
  }
  const node = rows.nodes[index], live = !!node && !node.lost
  switch (key) {
    case 'right':
      if (!expandable(node)) return none
      if (!node.expanded) return { type: 'expand', id }
      return index < last && rows.levels[index + 1] > rows.levels[index] ? select(index + 1) : none
    case 'left': {
      if (expandable(node) && node.expanded) return { type: 'collapse', id }
      const parent = parentIndex(rows, index)
      return parent < 0 ? none : select(parent)
    }
    case 'enter': return expandable(node) ? { type: 'toggle', id } : live ? { type: 'activate', id } : none
    case 'expand': return expandable(node) && !node.expanded ? { type: 'expand', id } : none
    case 'collapse': return node?.expanded ? { type: 'collapse', id } : none
    case 'expandSiblings': return node ? { type: 'expandSiblings', id } : none
    default: return none
  }
}

const matches = (lower: string, prefix: string) => {
  if (lower.startsWith(prefix)) return true
  // Schema-qualified labels also match by the part after the schema: "ord" finds "dbo.Orders".
  const dot = lower.indexOf('.')
  return dot >= 0 && lower.startsWith(prefix, dot + 1)
}
/**
 * The row type-ahead moves to, or −1: the next node row (wrapping) whose label starts with `buffer`. A one-character
 * buffer, or one character repeated ("ddd"), searches from the row after `from`, so repeating a key cycles; a longer
 * buffer searches from `from`, so typing on extends the current match.
 */
export function typeAhead(rows: VisibleRows, from: number, buffer: string): number {
  if (!buffer || !rows.count) return -1
  let prefix = buffer.toLocaleLowerCase()
  const first = prefix[0], repeated = [...prefix].every(char => char === first)
  if (repeated) prefix = first
  const start = repeated || from < 0 ? from + 1 : from
  const { count, nodes } = rows
  for (let step = 0; step < count; step++) {
    const index = ((start + step) % count + count) % count
    const node = nodes[index]
    if (node && matches(node.lower, prefix)) return index
  }
  return -1
}

/**
 * Keys the tree swallows when type-ahead does not take them: Space and Shift+Space would scroll it a page and leave the
 * selected row out of view, and the Windows tree ignores them. Type-ahead takes a space only after other text.
 */
export function swallowedKey(event: { readonly key: string; readonly ctrlKey?: boolean; readonly altKey?: boolean; readonly metaKey?: boolean; readonly isComposing?: boolean }): boolean {
  return event.key === ' ' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing
}

/** Type-ahead input: printable keys without Ctrl, Alt or Meta, outside IME composition, reset after a pause. */
export class TypeAheadBuffer {
  private text = ''
  private last = -Infinity
  constructor(private readonly now: () => number = () => performance.now(), private readonly resetMs: number = explorerLimits.typeAheadMs, private readonly max: number = explorerLimits.typeAheadMax) {}
  get value(): string { return this.now() - this.last > this.resetMs ? '' : this.text }
  /** The search text after `event`, or undefined when the key is not type-ahead input. */
  accept(event: { readonly key: string; readonly ctrlKey?: boolean; readonly altKey?: boolean; readonly metaKey?: boolean; readonly isComposing?: boolean }): string | undefined {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return undefined
    const { key } = event
    // One code point that is not a control character: named keys ("Enter", "F5") have longer names.
    if ([...key].length !== 1 || /\p{Cc}/u.test(key)) return undefined
    const now = this.now()
    if (now - this.last > this.resetMs) this.text = ''
    if (key === ' ' && !this.text) return undefined
    this.last = now
    if (this.text.length + key.length <= this.max) this.text += key
    return this.text
  }
  clear(): void { this.text = ''; this.last = -Infinity }
}

/** Whether expanding the node runs catalog SQL: listing folders, databases (state check) and tables with a history row. */
export function needsQuery(node: Pick<TreeNode, 'kind' | 'folder' | 'subtype' | 'syntheticKind'>): boolean {
  if (node.syntheticKind === 'pinnedFolder' || node.syntheticKind === 'connectionFolder') return false
  if (node.kind === 'folder') return !!(node.folder && folderSpecs[node.folder].list)
  if (node.kind === 'database') return true
  return !!node.subtype && !!kindSpecs[node.kind].historyLookup?.includes(node.subtype)
}
/**
 * What `*` does for a node: every collapsed expandable sibling (itself included) is expanded. Those already loaded, and
 * those served without SQL, go in `expand`; those that need a query go in `load`. At most `cap` of them may need a
 * request, SQL or not, so `*` on one of 10,000 tables sends 50 requests rather than flooding the queue; the rest are
 * `skipped`.
 */
export function siblingPlan(nodes: NodeTable, roots: readonly number[], id: number, cap: number = explorerLimits.siblingLoads): { expand: number[]; load: number[]; skipped: number } {
  const plan = { expand: [] as number[], load: [] as number[], skipped: 0 }
  const node = nodes.get(id)
  if (!node) return plan
  const siblings = node.parent ? nodes.get(node.parent)?.children ?? [] : roots.map(root => nodes.get(root))
  let requests = 0
  for (const value of siblings) {
    if (!expandable(value) || value.expanded) continue
    if (value.load === 'loaded') { plan.expand.push(value.id); continue }
    if (requests >= cap) { plan.skipped++; continue }
    requests++
    if (needsQuery(value)) plan.load.push(value.id)
    else plan.expand.push(value.id)
  }
  return plan
}
