import { z } from 'zod'
import { boundedLayoutData, createLayoutStateParser, maxLayoutStateBytes, positiveLayoutSize } from './dock-layout-schema'
import { isOutputPane, maxLayoutFileBytes, migrateLayoutV1, parseWorkspaceLayout, type WorkspaceLayout } from './legacy-sql-layouts'
import { emptySqlLayoutState, parseSqlLayout, parseSqlLayoutState, type SqlLayoutState, type SqlWorkspaceLayout } from './sql-layouts-v4'

export interface SqlLayoutUpgradeReport {
  reset?: 'all' | 'current'
  dropped: string[]
  outputMoved: boolean
}

export interface SqlLayoutUpgrade {
  state: SqlLayoutState
  /** Only the old current layout can seed the initial Below fraction. */
  seed?: number
  report?: SqlLayoutUpgradeReport
  /** If false, the converted layout can be used in memory only. */
  fits: boolean
}

type Node = WorkspaceLayout['grid']['root']
type Group = Exclude<Node['data'], Node[]>
interface Path {
  group: Group
  nodes: Node[]
}

function paths(node: Node, ancestors: Node[] = []): Path[] {
  const nodes = [...ancestors, node]
  return Array.isArray(node.data) ? node.data.flatMap(child => paths(child, nodes)) : [{ group: node.data, nodes }]
}

// Dockview restores the last tab when a group omits activeView.
const selectedView = (group: Group) => group.activeView ?? group.views.at(-1)
const hidden = (path: Path) => path.nodes.some(node => node.visible === false)
const children = (node: Node) => Array.isArray(node.data) ? node.data : []
const horizontal = (grid: WorkspaceLayout['grid'], depth: number) => (grid.orientation === 'HORIZONTAL') === (depth % 2 === 0)

/** Distinct leaves of one tree. Their first different nodes are the two allocations on the surviving axis. */
function divergence(left: Path, right: Path) {
  return left.nodes.findIndex((node, index) => node !== right.nodes[index])
}

function outputPlacement(source: WorkspaceLayout): { outputMoved: boolean; seed?: number } {
  const moved = { outputMoved: true }
  if (source.windows?.some(window => window.panes.some(isOutputPane))) return moved
  const outputs = Object.keys(source.panels).filter(isOutputPane)
  if (!outputs.length) return { outputMoved: false }
  const dock = paths(source.grid.root)
  const editor = dock.find(path => path.group.views.includes('editor'))
  const output = dock.find(path => path.group.views.length === outputs.length && path.group.views.every(isOutputPane))
  if (!editor || !output || hidden(editor) || hidden(output) || selectedView(editor.group) !== 'editor') return moved

  const depth = divergence(editor, output)
  if (horizontal(source.grid, depth - 1)) return moved
  const siblings = children(editor.nodes[depth - 1])
  const above = editor.nodes[depth], below = output.nodes[depth]
  if (siblings.indexOf(above) + 1 !== siblings.indexOf(below)) return moved
  // An output spanning Explorer and the editor still has a reliable height but a different placement.
  // A split inside the lower section or a second vertical split above makes the local ratio ambiguous.
  if (paths(below).length !== 1 || editor.nodes.some((node, i) => i >= depth && !horizontal(source.grid, i) && children(node).length > 1)) return moved
  const outputMoved = editor.group.views.length !== 1 || paths(above).length !== 1 || output.nodes.some((node, i) =>
    i > 0 && !horizontal(source.grid, i - 1) && children(output.nodes[i - 1]).at(-1) !== node)
  const editorHeight = positiveLayoutSize(above.size), outputHeight = positiveLayoutSize(below.size)
  if (!editorHeight || !outputHeight || !source.grid.height || !source.grid.width ||
    [...editor.nodes, ...output.nodes].some(node => node.size === 0)) return { outputMoved }
  const seed = outputHeight / (editorHeight + outputHeight)
  return seed > 0 && seed < 1 ? { outputMoved, seed } : { outputMoved }
}

/** Infer missing sizes from the unallocated space. An explicit zero, including a hidden group's cached size, survives. */
function allocations(siblings: Node[], extent: number) {
  const visible = siblings.filter(child => child.visible !== false)
  const missing = visible.filter(child => child.size === undefined).length
  const remaining = extent - visible.reduce((sum, child) => sum + (child.size ?? 0), 0)
  const average = Math.max(1, Math.round(extent / Math.max(1, visible.length)))
  const share = missing > 0 && remaining >= missing ? Math.floor(remaining / missing) : average
  const hiddenSize = Math.max(1, Math.round(extent / Math.max(1, siblings.length)))
  let extra = remaining - share * missing
  const sizes = new Map<Node, number>()
  for (const child of siblings) {
    if (child.size !== undefined) sizes.set(child, child.size)
    else if (child.visible === false) sizes.set(child, hiddenSize)
    else sizes.set(child, extra-- > 0 ? share + 1 : share)
  }
  return sizes
}

function stripOutput(layout: WorkspaceLayout, source: WorkspaceLayout): SqlWorkspaceLayout {
  const { grid } = layout
  const width = positiveLayoutSize(grid.width) ?? 800
  const height = positiveLayoutSize(grid.height) ?? 600
  const grids = [source.grid, ...(source.floatingGroups ?? []).flatMap(item => item.grid ? [item.grid] : [])]
  const originals = grids.flatMap(raw => paths(raw.root).map(path => ({ raw, path })))
  const kept = paths(grid.root).filter(path => path.group.views.some(id => !isOutputPane(id)))

  // There are only two surviving pane IDs, hence at most one split. Discard every other branch,
  // keeping the axis, order and sibling proportions at their common parent, even through nested collapses.
  const depth = kept.length === 2 ? divergence(kept[0], kept[1]) : 1
  const parent = kept[0]?.nodes[depth - 1] ?? grid.root
  const across = horizontal(grid, depth - 1)
  const extent = across ? width : height
  const siblings = children(parent)
  // Infer missing allocations before hoisting. Only ancestors splitting along this same axis contribute.
  let local = depth % 2 === 0 ? positiveLayoutSize(grid.root.size) ?? extent : extent
  for (let i = depth % 2 ? 1 : 2; i < depth; i += 2) {
    const nodes = kept[0].nodes
    local = positiveLayoutSize(allocations(children(nodes[i - 1]), local).get(nodes[i])) ?? local
  }
  const sizes = allocations(siblings, local)
  const leaves = kept.map(path => {
    const { hideHeader: _header, ...group } = path.group
    const views = group.views.filter(id => !isOutputPane(id))
    const selected = selectedView(group)
    const activeView = selected && views.includes(selected) ? selected : views[0]
    // Legacy floating normalisation can hoist a hidden branch or fill a zero size. Match from the
    // leaf upwards, because the leading branches may have changed and opposite axes are unrelated.
    const original = originals.find(item => item.path.group.id === group.id)
    const level = original ? original.path.nodes.length - (path.nodes.length - depth) : 0
    const zero = original && level > 0 && horizontal(original.raw, level - 1) === across && original.path.nodes[level].size === 0
    return {
      type: 'leaf',
      data: { ...group, views, activeView },
      size: zero ? 0 : sizes.get(path.nodes[depth])!,
      ...(original && hidden(original.path) ? { visible: false } : {})
    }
  })
  const visible = leaves.filter(leaf => leaf.visible !== false)
  const total = visible.reduce((sum, leaf) => sum + leaf.size, 0)
  const reclaimed = siblings.filter(node => node.visible !== false).length > visible.length
  if (total > 0 && (depth > 1 || reclaimed)) {
    for (const leaf of visible) leaf.size = (leaf.size / total) * extent
  }

  const active = leaves.find(leaf => leaf.data.id === layout.activeGroup) ??
    visible.find(leaf => leaf.data.views.includes('editor')) ?? visible[0] ?? leaves[0]
  const windows = layout.windows?.filter(window => window.panes.includes('explorer'))
    .map(window => ({ ...window, panes: ['explorer'], active: 'explorer' }))
  return parseSqlLayout({
    grid: { width, height, orientation: across ? 'HORIZONTAL' : 'VERTICAL', root: { type: 'branch', size: across ? height : width, data: leaves } },
    panels: Object.fromEntries(Object.entries(layout.panels).filter(([id]) => !isOutputPane(id))),
    ...(active && { activeGroup: active.data.id }),
    ...(windows?.length && { windows })
  })
}

function convert(version: number, value: unknown) {
  boundedLayoutData(value, maxLayoutFileBytes)
  const source = (version === 1 ? migrateLayoutV1(value) : value) as WorkspaceLayout
  // The legacy parser validates the source before normalising floating groups and filling missing dimensions.
  const normalized = parseWorkspaceLayout(source)
  return { layout: stripOutput(normalized, source), ...outputPlacement(source) }
}

const imports = createLayoutStateParser({
  version: 4 as const,
  acceptedVersions: [1, 2, 3, 4],
  fileKind: 'varia-workspace-layout' as const,
  parseLayout: parseSqlLayout,
  migrateLayout: (version, layout) => version === 4 ? layout : convert(version, layout).layout
})

/** Explicit imports are all-or-nothing. They never seed a split or trigger an upgrade notice. */
export const parseSqlLayoutFile = (value: unknown): SqlWorkspaceLayout => imports.parseFile(value)

const savedLimit = 20
const envelope = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  current: z.unknown(),
  saved: z.array(z.object({ id: z.uuid(), name: z.string().trim().min(1).max(64), layout: z.unknown().optional() }).strict()).max(savedLimit)
}).strict().refine(({ saved }) => new Set(saved.map(entry => entry.id.toLowerCase())).size === saved.length &&
  new Set(saved.map(entry => entry.name.toLowerCase())).size === saved.length)

function fits(state: SqlLayoutState, byteLimit: number) {
  // Match writeJsonAtomic, including UTF-8, pretty printing and its trailing line feed.
  const bytes = new TextEncoder().encode(JSON.stringify(state, null, 2) + '\n')
  return bytes.byteLength <= Math.min(byteLimit, maxLayoutStateBytes)
}

/**
 * Main reads the legacy file with readJsonFile(path, maxLayoutStateBytes). Check the envelope shallowly:
 * even serializing the whole input again could overflow the stack on a single malformed saved layout.
 */
export function upgradeSqlLayoutState(value: unknown, byteLimit = maxLayoutStateBytes): SqlLayoutUpgrade {
  // Reject an overlong array before Zod visits each entry and constructs errors for them.
  const entries = (value as { saved?: unknown } | null)?.saved
  const parsed = Array.isArray(entries) && entries.length <= savedLimit ? envelope.safeParse(value) : undefined
  const state = emptySqlLayoutState()
  if (!parsed?.success) return { state, report: { reset: 'all', dropped: [], outputMoved: false }, fits: fits(state, byteLimit) }
  const { version, current, saved } = parsed.data
  const report: SqlLayoutUpgradeReport = { dropped: [], outputMoved: false }
  let seed: number | undefined
  if (current !== null) {
    try {
      const result = convert(version, current)
      state.current = result.layout
      report.outputMoved = result.outputMoved
      seed = result.seed
    } catch { report.reset = 'current' }
  }
  for (const entry of saved) {
    try { state.saved.push({ ...entry, layout: convert(version, entry.layout).layout }) }
    catch { report.dropped.push(entry.name) }
  }
  const checked = parseSqlLayoutState(state)
  return {
    state: checked,
    fits: fits(checked, byteLimit),
    ...(seed !== undefined && { seed }),
    ...(report.reset || report.dropped.length || report.outputMoved ? { report } : {})
  }
}
