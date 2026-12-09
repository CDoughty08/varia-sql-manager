import { z } from 'zod'
import type { SerializedDockview } from 'dockview-react'
import { popoutLimits } from './popouts'

export const maxLayoutFileBytes = 200_000
export const maxLayoutStateBytes = 1_000_000

export interface GenericPopoutLayout<TPopoutPaneId extends string> {
  id: string
  panes: TPopoutPaneId[]
  active: TPopoutPaneId
  bounds: { x: number; y: number; width: number; height: number }
}

export type GenericWorkspaceLayout<TPopoutPaneId extends string> = SerializedDockview & {
  windows?: GenericPopoutLayout<TPopoutPaneId>[]
}

export interface GenericSavedLayout<TLayout> {
  id: string
  name: string
  layout: TLayout
}

export interface GenericLayoutState<TLayout, TVersion extends number = number> {
  version: TVersion
  current: TLayout | null
  saved: GenericSavedLayout<TLayout>[]
}

export interface GenericLayoutLoad<TState> {
  state: TState
  warning?: string
}

const dimension = z.number().finite().min(0).max(32_000)
const maximum = dimension.nullish().transform(value => value ?? undefined)
const identifier = z.string().min(1).max(64).refine(value => !['__proto__', 'constructor', 'prototype'].includes(value))
const constraintsSchema = z.object({
  minimumWidth: dimension.optional(),
  minimumHeight: dimension.optional(),
  maximumWidth: maximum,
  maximumHeight: maximum
}).strict()

const positionSchema = z.object({
  width: dimension.min(1),
  height: dimension.min(1),
  left: z.number().finite().min(-32_000).max(32_000).optional(),
  top: z.number().finite().min(-32_000).max(32_000).optional(),
  right: z.number().finite().min(-32_000).max(32_000).optional(),
  bottom: z.number().finite().min(-32_000).max(32_000).optional()
}).strict().refine(
  value => (value.left === undefined) !== (value.right === undefined) && (value.top === undefined) !== (value.bottom === undefined),
  'A floating panel needs one horizontal and one vertical anchor.'
)

const coordinate = z.number().int().min(-32_000).max(32_000)

/** Bounds depth and serialized byte length before passing unknown JSON to recursive Zod schemas. */
export function boundedLayoutData(value: unknown, bytes: number): void {
  let visited = 0
  function visit(item: unknown, depth: number) {
    if (++visited > 5000 || depth > 32) throw new Error('Layout data is too complex.')
    if (item && typeof item === 'object') Object.values(item).forEach(child => visit(child, depth + 1))
  }
  visit(value, 0)
  if (JSON.stringify(value)?.length > bytes) throw new Error('Layout data exceeds its size limit.')
}

const flip = (value: 'HORIZONTAL' | 'VERTICAL') => value === 'HORIZONTAL' ? 'VERTICAL' : 'HORIZONTAL'
export const positiveLayoutSize = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
const finiteSize = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

interface LayoutGroupData<TPaneId extends string> {
  id: string
  views: TPaneId[]
  activeView?: TPaneId
  hideHeader?: boolean
  locked?: boolean | 'no-drop-target'
  headerPosition?: 'top' | 'bottom' | 'left' | 'right'
  skipSetActive?: boolean
  constraints?: z.infer<typeof constraintsSchema>
  initialWidth?: number
  initialHeight?: number
}

type LayoutTreeNode<TPaneId extends string> =
  | { type: 'leaf'; data: LayoutGroupData<TPaneId>; size?: number; visible?: boolean }
  | { type: 'branch'; data: LayoutTreeNode<TPaneId>[]; size?: number; visible?: boolean }

function populateGridSizes<TPaneId extends string>(
  root: Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }>,
  width: number,
  height: number,
  orientation: 'HORIZONTAL' | 'VERTICAL',
  orientationChanged: boolean
): Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }> {
  const effectiveWidth = positiveLayoutSize(width) ?? 800
  const effectiveHeight = positiveLayoutSize(height) ?? 600
  const rootOrthoSize = (!orientationChanged ? positiveLayoutSize(root.size) : undefined) ?? (orientation === 'VERTICAL' ? effectiveWidth : effectiveHeight)
  const rootSplitSize = orientation === 'VERTICAL' ? effectiveHeight : effectiveWidth
  const sizeBranch = (
    branch: Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }>,
    splitSize: number,
    orthoSize: number
  ): Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }> => {
    const visible = branch.data.map(child => child.visible !== false)
    const explicit = branch.data.map((child, i) => visible[i] ? positiveLayoutSize(child.size) : finiteSize(child.size))
    const unsizedVisible = explicit.filter((size, i) => visible[i] && size === undefined).length
    let base = 0, extra = 0
    if (unsizedVisible > 0) {
      const used = explicit.reduce<number>((sum, size, i) => sum + (visible[i] && size !== undefined ? size : 0), 0)
      const visibleCount = visible.filter(Boolean).length
      const remaining = splitSize - used
      const budget = remaining >= unsizedVisible ? remaining : Math.max(unsizedVisible, Math.round(splitSize / Math.max(1, visibleCount)) * unsizedVisible)
      base = Math.floor(budget / unsizedVisible)
      extra = budget - base * unsizedVisible
    }
    const hiddenFallback = Math.max(1, Math.round(splitSize / Math.max(1, branch.data.length)))
    let nth = 0
    const data = branch.data.map((child, i) => {
      const childSize = explicit[i] ?? (visible[i] ? (nth++ < extra ? base + 1 : base) : hiddenFallback)
      if (child.type === 'leaf') return { ...child, size: childSize }
      const childOrtho = positiveLayoutSize(childSize) ?? orthoSize
      return sizeBranch(child, orthoSize, childOrtho)
    })
    return { ...branch, data, size: orthoSize }
  }
  return sizeBranch(root, rootSplitSize, rootOrthoSize)
}

export interface WorkspaceLayoutSchemaOptions<TPaneId extends string, TPopoutPaneId extends TPaneId> {
  readonly paneIds: readonly [TPaneId, ...TPaneId[]]
  readonly popoutPaneIds: readonly [TPopoutPaneId, ...TPopoutPaneId[]]
  readonly paneTitles: Readonly<Record<TPaneId, string>>
  readonly maxFileBytes?: number
  readonly errorPrefix?: string
}

/**
 * Builds a strict Dockview + popout layout Zod schema and normalizing parser for any workspace's pane set.
 * Floating groups from legacy layouts are flattened into the grid with positive sizes; panel titles and renderer
 * mode are normalized against `paneTitles`.
 */
export function createWorkspaceLayoutSchema<TPaneId extends string, TPopoutPaneId extends TPaneId>(
  options: WorkspaceLayoutSchemaOptions<TPaneId, TPopoutPaneId>
) {
  const { paneIds, popoutPaneIds, paneTitles } = options
  const fileBytes = options.maxFileBytes ?? maxLayoutFileBytes
  const errorPrefix = options.errorPrefix ?? 'Invalid or unsupported workspace layout'
  const paneEnum = z.enum(paneIds)
  const popoutEnum = z.enum(popoutPaneIds)

  const groupSchema = z.object({
    id: identifier,
    views: z.array(paneEnum).min(1).max(paneIds.length),
    activeView: paneEnum.optional(),
    hideHeader: z.boolean().optional(),
    locked: z.union([z.boolean(), z.literal('no-drop-target')]).optional(),
    headerPosition: z.enum(['top', 'bottom', 'left', 'right']).optional(),
    skipSetActive: z.boolean().optional(),
    constraints: constraintsSchema.optional(),
    initialWidth: dimension.optional(),
    initialHeight: dimension.optional()
  }).strict()

  const nodeSchema: z.ZodType<LayoutTreeNode<TPaneId>> = z.lazy(() => z.discriminatedUnion('type', [
    z.object({ type: z.literal('leaf'), data: groupSchema, size: dimension.optional(), visible: z.boolean().optional() }).strict(),
    z.object({ type: z.literal('branch'), data: z.array(nodeSchema).max(paneIds.length), size: dimension.optional(), visible: z.boolean().optional() }).strict()
  ]))

  const gridSchema = z.object({
    root: nodeSchema,
    width: dimension,
    height: dimension,
    orientation: z.enum(['HORIZONTAL', 'VERTICAL'])
  }).strict()

  const panelSchema = z.object({
    id: paneEnum,
    contentComponent: z.literal('workbench').default('workbench'),
    tabComponent: z.literal('props.defaultTabComponent').optional(),
    title: z.string().max(64).optional(),
    renderer: z.enum(['always', 'onlyWhenVisible']).default('always'),
    params: z.object({}).strict().optional(),
    minimumWidth: dimension.optional(),
    minimumHeight: dimension.optional(),
    maximumWidth: maximum,
    maximumHeight: maximum,
    pinned: z.boolean().optional()
  }).strict()

  const windowSchema = z.object({
    id: z.uuid(),
    panes: z.array(popoutEnum).min(1).max(popoutPaneIds.length),
    active: popoutEnum,
    bounds: z.object({
      x: coordinate,
      y: coordinate,
      width: z.number().int().min(popoutLimits.minWidth).max(popoutLimits.maxSize),
      height: z.number().int().min(popoutLimits.minHeight).max(popoutLimits.maxSize)
    }).strict()
  }).strict()

  const panelsShape = Object.fromEntries(paneIds.map(id => [id, panelSchema.optional()])) as Record<TPaneId, z.ZodOptional<typeof panelSchema>>

  const layoutSchema = z.object({
    grid: gridSchema,
    panels: z.object(panelsShape).strict(),
    activeGroup: identifier.optional(),
    floatingGroups: z.array(z.object({
      data: groupSchema.optional(),
      grid: gridSchema.optional(),
      position: positionSchema
    }).strict().refine(
      value => (value.data === undefined) !== (value.grid === undefined),
      'A floating group needs exactly one layout.'
    )).max(paneIds.length).optional(),
    windows: z.array(windowSchema).max(popoutPaneIds.length).optional()
  }).strict().superRefine((layout, context) => {
    const seen = new Set<string>()
    const groups = new Set<string>()
    let nodes = 0
    function group(value: LayoutGroupData<TPaneId>) {
      if (groups.has(value.id) || (value.activeView && !value.views.includes(value.activeView))) context.addIssue({ code: 'custom', message: 'Invalid panel group.' })
      groups.add(value.id)
      for (const id of value.views) {
        if (seen.has(id)) context.addIssue({ code: 'custom', message: 'A panel is referenced more than once.' })
        seen.add(id)
      }
    }
    function node(value: LayoutTreeNode<TPaneId>, depth: number) {
      if (++nodes > 16 || depth > 8) { context.addIssue({ code: 'custom', message: 'Layout is too complex.' }); return }
      if (value.type === 'leaf') group(value.data)
      else {
        if (depth > 0 && value.data.length === 0) context.addIssue({ code: 'custom', message: 'An inner split cannot be empty.' })
        value.data.forEach(child => node(child, depth + 1))
      }
    }
    function grid(value: z.infer<typeof gridSchema>) {
      if (value.root.type !== 'branch') context.addIssue({ code: 'custom', message: 'The layout root must be a split.' })
      node(value.root, 0)
    }
    grid(layout.grid)
    for (const floating of layout.floatingGroups ?? []) { if (floating.data) group(floating.data); else grid(floating.grid!) }
    const windowIds = new Set<string>(), popped = new Set<string>()
    const panelsRecord = layout.panels as Partial<Record<TPaneId, z.infer<typeof panelSchema>>>
    for (const item of layout.windows ?? []) {
      if (windowIds.has(item.id) || !item.panes.includes(item.active)) context.addIssue({ code: 'custom', message: 'Invalid popout window.' })
      windowIds.add(item.id)
      for (const id of item.panes) {
        if (seen.has(id) || popped.has(id) || panelsRecord[id]) context.addIssue({ code: 'custom', message: 'A panel is referenced more than once.' })
        popped.add(id)
      }
    }
    for (const id of paneIds) {
      const panel = panelsRecord[id]
      if (seen.has(id) !== !!panel || (panel && panel.id !== id)) context.addIssue({ code: 'custom', path: ['panels', id], message: 'Panel definitions and layout references must agree.' })
      if (panel) { panel.title = paneTitles[id]; panel.renderer = 'always' }
    }
    if (layout.activeGroup && !groups.has(layout.activeGroup)) context.addIssue({ code: 'custom', message: 'Unknown active group.' })
  })

  function parseLayout(value: unknown): GenericWorkspaceLayout<TPopoutPaneId> {
    boundedLayoutData(value, fileBytes)
    const serialized = JSON.stringify(value)
    const parsed = layoutSchema.safeParse(serialized ? JSON.parse(serialized) : undefined)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Error(errorPrefix + (issue.path.length ? ' at ' + issue.path.join('.') : '') + ': ' + issue.message)
    }
    const { floatingGroups, ...normalized } = parsed.data
    if (normalized.grid.root.type === 'branch' && floatingGroups?.length) {
      const initialOrientation = normalized.grid.orientation
      let orientation = initialOrientation
      const rootNode: Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }> = normalized.grid.root
      let rootData: LayoutTreeNode<TPaneId>[] = [...rootNode.data]
      for (const floating of floatingGroups) {
        if (floating.data) {
          rootData.push({ type: 'leaf', data: floating.data })
          continue
        }
        const fg = floating.grid!
        if (fg.root.type !== 'branch' || fg.root.data.length === 0) continue
        let fgNode: Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }> = fg.root
        let fgOrientation = fg.orientation
        while (fgNode.data.length === 1 && fgNode.data[0].type === 'branch') {
          fgNode = fgNode.data[0]
          fgOrientation = flip(fgOrientation)
        }
        if (fgOrientation === orientation) {
          rootData.push(...fgNode.data)
        } else if (fgNode.data.length === 1 && fgNode.data[0].type === 'leaf') {
          const leaf = { ...fgNode.data[0] }
          delete leaf.size
          rootData.push(leaf)
        } else {
          rootData.push({ type: 'branch', data: fgNode.data })
        }
      }
      while (rootData.length === 1 && rootData[0].type === 'branch') {
        rootData = rootData[0].data
        orientation = flip(orientation)
      }
      const mergedRoot: Extract<LayoutTreeNode<TPaneId>, { type: 'branch' }> = { ...rootNode, data: rootData }
      const width = positiveLayoutSize(normalized.grid.width) ?? 800
      const height = positiveLayoutSize(normalized.grid.height) ?? 600
      const sizedRoot = populateGridSizes(mergedRoot, width, height, orientation, orientation !== initialOrientation)
      normalized.grid = { ...normalized.grid, width, height, orientation, root: sizedRoot }
    }
    return JSON.parse(JSON.stringify(normalized)) as GenericWorkspaceLayout<TPopoutPaneId>
  }

  return { layoutSchema, parseLayout }
}

export interface LayoutStateParserOptions<TLayout, TVersion extends number, TKind extends string> {
  readonly version: TVersion
  readonly acceptedVersions?: readonly number[]
  readonly fileKind: TKind
  readonly parseLayout: (value: unknown) => TLayout
  readonly migrateLayout?: (version: number, layout: unknown) => unknown
  readonly maxStateBytes?: number
  readonly maxFileBytes?: number
  readonly invalidFileError?: string
}

/** Builds `parseState`, `formatFile`, and `parseFile` with strict version, kind, and saved-layout uniqueness checks. */
export function createLayoutStateParser<TLayout, TVersion extends number, TKind extends string>(
  options: LayoutStateParserOptions<TLayout, TVersion, TKind>
) {
  const { version, fileKind, parseLayout, migrateLayout } = options
  const stateBytes = options.maxStateBytes ?? maxLayoutStateBytes
  const fileBytes = options.maxFileBytes ?? maxLayoutFileBytes
  const invalidFileError = options.invalidFileError ?? 'Invalid or unsupported Varia layout file.'
  const accepted = options.acceptedVersions ?? [version]
  const versionSchema = accepted.length === 1
    ? z.literal(accepted[0]!)
    : z.union(accepted.map(v => z.literal(v)) as [z.ZodLiteral<number>, z.ZodLiteral<number>, ...z.ZodLiteral<number>[]])

  function emptyState(): GenericLayoutState<TLayout, TVersion> {
    return { version, current: null, saved: [] }
  }

  function parseState(value: unknown): GenericLayoutState<TLayout, TVersion> {
    boundedLayoutData(value, stateBytes)
    const parsed = z.object({
      version: versionSchema,
      current: z.unknown(),
      saved: z.array(z.object({
        id: z.uuid(),
        name: z.string().trim().min(1).max(64),
        layout: z.unknown()
      }).strict()).max(20)
    }).strict().parse(value)
    const ids = new Set<string>(), names = new Set<string>()
    for (const saved of parsed.saved) {
      if (ids.has(saved.id) || names.has(saved.name.toLowerCase())) throw new Error('Saved layout names and IDs must be unique.')
      ids.add(saved.id); names.add(saved.name.toLowerCase())
    }
    const read = (layout: unknown) => parseLayout(migrateLayout ? migrateLayout(parsed.version, layout) : layout)
    return {
      version,
      current: parsed.current === null ? null : read(parsed.current),
      saved: parsed.saved.map(saved => ({ ...saved, layout: read(saved.layout) }))
    }
  }

  function formatFile(layout: TLayout): { kind: TKind; version: TVersion; layout: TLayout } {
    return { kind: fileKind, version, layout: parseLayout(layout) }
  }

  function parseFile(value: unknown): TLayout {
    boundedLayoutData(value, fileBytes)
    const file = z.object({ kind: z.literal(fileKind), version: versionSchema, layout: z.unknown() }).strict().safeParse(value)
    if (!file.success) throw new Error(invalidFileError)
    return parseLayout(migrateLayout ? migrateLayout(file.data.version, file.data.layout) : file.data.layout)
  }

  return { emptyState, parseState, formatFile, parseFile }
}

/**
 * The layout with hidden grid group `groupId` visible again at the size it had, taken back from the last visible sibling.
 */
export function withGroupShown<TLayout>(layout: TLayout, groupId: string): TLayout {
  type Item = { type?: string; data?: unknown; size?: number; visible?: boolean }
  const copy = JSON.parse(JSON.stringify(layout)) as { grid: { root: Item } }
  const branch = (item: Item): boolean => {
    if (item?.type !== 'branch' || !Array.isArray(item.data)) return false
    const children = item.data as Item[]
    const leaf = children.find(child => child?.type === 'leaf' && (child.data as { id?: unknown } | undefined)?.id === groupId && child.visible === false)
    if (!leaf) return children.some(branch)
    delete leaf.visible
    const sibling = children.filter(child => child !== leaf && child.visible !== false && typeof child.size === 'number').at(-1)
    if (sibling && typeof leaf.size === 'number') sibling.size = Math.max(0, sibling.size! - leaf.size)
    return true
  }
  branch(copy.grid.root)
  return copy as unknown as TLayout
}

/**
 * The layout without hidden-header state so saved/exported layouts defer to `hidesHeader` and Panel Tabs.
 */
export function withoutHeaderState<TLayout>(layout: TLayout): TLayout {
  const copy = JSON.parse(JSON.stringify(layout)) as {
    grid: { root: unknown }
    floatingGroups?: { data?: Record<string, unknown>; grid?: { root: unknown } }[]
  }
  const node = (value: unknown): void => {
    const item = value as { type?: string; data?: unknown }
    if (item?.type === 'leaf' && item.data && typeof item.data === 'object') delete (item.data as Record<string, unknown>).hideHeader
    else if (item?.type === 'branch' && Array.isArray(item.data)) item.data.forEach(node)
  }
  node(copy.grid.root)
  for (const floating of copy.floatingGroups ?? []) {
    if (floating.data) delete floating.data.hideHeader
    if (floating.grid) node(floating.grid.root)
  }
  return copy as unknown as TLayout
}

/** Preserves a hidden main-window workspace grid layout while updating persisted popout window snapshots. */
export function mergeHiddenPopoutLayout<TLayout extends { windows?: unknown }, TPopout>(
  current: TLayout,
  popped: readonly TPopout[],
  parse: (value: unknown) => TLayout
): TLayout {
  const { windows: _prevWindows, ...gridOnly } = current
  return parse({ ...gridOnly, ...(popped.length ? { windows: [...popped] } : {}) })
}
