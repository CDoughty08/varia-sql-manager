import type { SerializedDockview } from 'dockview-react'
import { editorGroupLimits, windowGroupId, type EditorGroupNode, type EditorGroupsLayout, type EditorPopoutWindow } from '../../../shared/editor-groups'
import { editorPopoutLimits } from '../../../shared/popouts'
import type { EditorGroupInfo } from '../services/editor-groups'

export const clampPopoutSize = (value: number, min: number): number =>
  Math.min(editorPopoutLimits.maxSize, Math.max(min, Math.round(Number.isFinite(value) ? value : min)))

export const clampPopoutCoordinate = (value: number): number =>
  Math.min(32_000, Math.max(-32_000, Math.round(Number.isFinite(value) ? value : 0)))

/** The groups in order from Dockview's layout, qualified by `windowId` (`main:<id>` or `<windowId>:<id>`). */
export function groupsOf(json: SerializedDockview, windowId?: string): EditorGroupInfo[] {
  const groups: EditorGroupInfo[] = []
  type Node = SerializedDockview['grid']['root']
  const leaf = (data: { id: string; views: string[]; activeView?: string }) => {
    groups.push({
      id: windowGroupId(windowId, data.id),
      documents: [...data.views],
      ...data.activeView ? { active: data.activeView } : {},
      ...windowId ? { windowId } : {},
      ...json.activeGroup === data.id ? { activeInWindow: true } : {}
    })
  }
  const walk = (node: Node) => {
    if (node.type === 'leaf') leaf(node.data as { id: string; views: string[]; activeView?: string })
    else (node.data as Node[]).forEach(walk)
  }
  walk(json.grid.root)
  return groups
}

/** The most groups side by side anywhere in Dockview's layout. */
export function groupColumns(json: SerializedDockview): number {
  type Node = SerializedDockview['grid']['root']
  const columns = (node: Node, horizontal: boolean): number => {
    if (node.type === 'leaf') return 1
    const children = (node.data as Node[]).map(child => columns(child, !horizontal))
    return horizontal ? children.reduce((sum, count) => sum + count, 0) : Math.max(1, ...children)
  }
  return Math.max(1, columns(json.grid.root, json.grid.orientation === 'HORIZONTAL'))
}

/** A group's least width: room for a tab's name beside the strip's count and buttons. A pane too narrow for that asks for
 *  less than an equal share, so the dividers can still move, down to Dockview's own minimum. */
export const groupMinimumWidth = (paneWidth: number, columns: number): number => Math.min(240, Math.max(100, Math.floor(paneWidth / columns * 0.8)))

type LeafNode = Extract<EditorGroupNode, { type: 'leaf' }>

export function appendViewsToLastLeaf(node: EditorGroupNode, extras: readonly number[]): EditorGroupNode {
  if (node.type === 'leaf') return { ...node, views: [...node.views, ...extras] }
  if (!node.children.length) return node
  const last = node.children.length - 1
  return { ...node, children: [...node.children.slice(0, last), appendViewsToLastLeaf(node.children[last], extras)] }
}

function measureTree(root: EditorGroupNode): { readonly leaves: LeafNode[]; readonly nodes: number; readonly maxDepth: number } {
  const leaves: LeafNode[] = []
  let nodes = 0, maxDepth = 0
  const walk = (node: EditorGroupNode, depth: number) => {
    nodes++
    if (depth > maxDepth) maxDepth = depth
    if (node.type === 'leaf') leaves.push(node)
    else node.children.forEach(child => walk(child, depth + 1))
  }
  walk(root, 0)
  return { leaves, nodes, maxDepth }
}

function foldLeaves(leaves: readonly LeafNode[], maxLeaves: number, activePlace: number | undefined): LeafNode[] {
  if (leaves.length <= maxLeaves) return leaves.map(({ size: _size, ...leaf }) => leaf)
  if (maxLeaves <= 0) return []
  const kept = leaves.slice(0, maxLeaves - 1).map(({ size: _size, ...leaf }) => leaf)
  const overflow = leaves.slice(maxLeaves - 1)
  const foldedViews = overflow.flatMap(leaf => leaf.views)
  const foldedActive = activePlace !== undefined && foldedViews.includes(activePlace) ? activePlace : overflow[0]?.active ?? foldedViews[0]
  const foldedRows = overflow[0]?.tabRows
  const foldedLeaf: LeafNode = {
    type: 'leaf',
    views: foldedViews,
    ...foldedActive !== undefined ? { active: foldedActive } : {},
    ...foldedRows ? { tabRows: foldedRows } : {}
  }
  return [...kept, foldedLeaf]
}

/**
 * Ensures a captured single- or multi-window layout obeys every `editorGroupsLayoutSchema` bound (per-window groups <= 16,
 * total groups <= 64, total nodes <= 128, depth <= 8, windows <= 16) and points `activeGroup` at `activePlace` when present.
 */
export function boundCapturedMultiWindow(layout: EditorGroupsLayout, activePlace: number | undefined): EditorGroupsLayout {
  let mainRoot: EditorGroupNode = layout.root.type === 'branch' ? layout.root : { type: 'branch', children: [layout.root] }
  let mainInfo = measureTree(mainRoot)
  const origMainLeafCount = mainInfo.leaves.length
  let mainFolded = false
  if (mainInfo.leaves.length > editorGroupLimits.groups || mainInfo.maxDepth > editorGroupLimits.depth) {
    mainRoot = { type: 'branch', children: foldLeaves(mainInfo.leaves, editorGroupLimits.groups, activePlace) }
    mainInfo = measureTree(mainRoot)
    mainFolded = true
  }

  const windows = (layout.windows ?? []).slice(0, editorGroupLimits.windows).map(win => {
    let winRoot: EditorGroupNode = win.root.type === 'branch' ? win.root : { type: 'branch', children: [win.root] }
    let info = measureTree(winRoot)
    if (info.leaves.length > editorGroupLimits.groups || info.maxDepth > editorGroupLimits.depth) {
      winRoot = { type: 'branch', children: foldLeaves(info.leaves, editorGroupLimits.groups, activePlace) }
      info = measureTree(winRoot)
    }
    return { win: { ...win, root: winRoot }, info }
  })

  // Enforce totalGroups <= maxTotalGroups (64) by folding leaves from the last windows first, then Main.
  let totalGroups = mainInfo.leaves.length + windows.reduce((sum, entry) => sum + entry.info.leaves.length, 0)
  if (totalGroups > editorGroupLimits.maxTotalGroups) {
    for (let index = windows.length - 1; index >= 0 && totalGroups > editorGroupLimits.maxTotalGroups; index--) {
      const current = windows[index].info.leaves.length
      if (current <= 1) continue
      const excess = totalGroups - editorGroupLimits.maxTotalGroups
      const target = Math.max(1, current - excess)
      const root: EditorGroupNode = { type: 'branch', children: foldLeaves(windows[index].info.leaves, target, activePlace) }
      const info = measureTree(root)
      totalGroups -= current - info.leaves.length
      windows[index] = { win: { ...windows[index].win, root }, info }
    }
    if (totalGroups > editorGroupLimits.maxTotalGroups && mainInfo.leaves.length > 1) {
      const target = Math.max(1, mainInfo.leaves.length - (totalGroups - editorGroupLimits.maxTotalGroups))
      mainRoot = { type: 'branch', children: foldLeaves(mainInfo.leaves, target, activePlace) }
      mainInfo = measureTree(mainRoot)
      mainFolded = true
    }
  }

  // Enforce totalNodes <= nodes (128) by flattening nested split branches in place until within budget.
  let nodes = mainInfo.nodes + windows.reduce((sum, entry) => sum + entry.info.nodes, 0)
  if (nodes > editorGroupLimits.nodes) {
    if (mainInfo.nodes > mainInfo.leaves.length + 1) {
      const prevNodes = mainInfo.nodes
      mainRoot = { type: 'branch', children: mainInfo.leaves.map(({ size: _size, ...leaf }) => leaf) }
      mainInfo = measureTree(mainRoot)
      nodes -= prevNodes - mainInfo.nodes
    }
    for (let index = 0; index < windows.length && nodes > editorGroupLimits.nodes; index++) {
      const entry = windows[index]
      if (entry.info.nodes <= entry.info.leaves.length + 1) continue
      const prevNodes = entry.info.nodes
      const root: EditorGroupNode = { type: 'branch', children: entry.info.leaves.map(({ size: _size, ...leaf }) => leaf) }
      const info = measureTree(root)
      nodes -= prevNodes - info.nodes
      windows[index] = { win: { ...entry.win, root }, info }
    }
  }

  const finalWindows: EditorPopoutWindow[] = windows.map(({ win, info }) => {
    const activeByPlace = activePlace === undefined ? -1 : info.leaves.findIndex(leaf => leaf.views.includes(activePlace))
    const activeGroup = activeByPlace >= 0
      ? activeByPlace
      : win.activeGroup !== undefined && win.activeGroup < info.leaves.length
        ? win.activeGroup
        : 0
    return { ...win, activeGroup }
  })

  const allLeaves: LeafNode[] = [...mainInfo.leaves, ...windows.flatMap(entry => entry.info.leaves)]
  const globalByPlace = activePlace === undefined ? -1 : allLeaves.findIndex(leaf => leaf.views.includes(activePlace))
  const fallbackGlobal = mainFolded && layout.activeGroup !== undefined && layout.activeGroup < origMainLeafCount
    ? Math.min(layout.activeGroup, Math.max(0, mainInfo.leaves.length - 1))
    : layout.activeGroup !== undefined && layout.activeGroup < allLeaves.length
      ? layout.activeGroup
      : 0
  const activeGroup = globalByPlace >= 0 ? globalByPlace : fallbackGlobal

  return {
    root: mainRoot,
    orientation: layout.orientation,
    width: layout.width,
    height: layout.height,
    ...finalWindows.length ? { windows: finalWindows } : {},
    activeGroup
  }
}
