// SQL layout versions 1–3. Keep this reader independent of the pane catalogue used by newer docks.
import {
  boundedLayoutData,
  createLayoutStateParser,
  createWorkspaceLayoutSchema,
  maxLayoutFileBytes,
  maxLayoutStateBytes,
  positiveLayoutSize,
  type GenericLayoutLoad,
  type GenericLayoutState,
  type GenericPopoutLayout,
  type GenericSavedLayout,
  type GenericWorkspaceLayout
} from './dock-layout-schema'
import { popoutLimits } from './popouts'

export const paneIds = ['explorer', 'editor', 'results', 'messages', 'plan', 'statistics'] as const
export type PaneId = typeof paneIds[number]
/** The panels that show the active query's output; by default they share one group, tabbed, below the editor. */
export const outputPaneIds = ['results', 'messages', 'plan', 'statistics'] as const
export type OutputPaneId = typeof outputPaneIds[number]
export const isOutputPane = (id: string): id is OutputPaneId => (outputPaneIds as readonly string[]).includes(id)
export const paneTitles: Record<PaneId, string> = { explorer: 'Object Explorer', editor: 'Query editor', results: 'Results', messages: 'Messages', plan: 'Execution plan', statistics: 'Client Statistics' }
/**
 * The panels that can move into a window of their own (Move into New Window). The query editor stays in the main window:
 * Monaco keeps per-document state (its styles, hover and suggest widgets, IME text area and clipboard handling) that it
 * does not move to a second document (docs/popout-windows.md).
 */
export const popoutPaneIds = ['explorer', 'results', 'messages', 'plan', 'statistics'] as const
export type PopoutPaneId = typeof popoutPaneIds[number]
export const canPopOut = (id: string): id is PopoutPaneId => (popoutPaneIds as readonly string[]).includes(id)
/** A popout window: its panels as tabs in order, the one it shows, and where it is on screen (content size, in the page's CSS pixels; main scales them by the zoom). */
export type PopoutLayout = GenericPopoutLayout<PopoutPaneId>
/** Dockview's layout of the main window, plus Varia's popout windows (version 3). */
export type WorkspaceLayout = GenericWorkspaceLayout<PopoutPaneId>
export type SavedLayout = GenericSavedLayout<WorkspaceLayout>
/**
 * Version 2 split version 1's one Query output panel (`output`) into Results, Messages and Execution plan; version 3 adds
 * popout windows (`windows`), which version 2 layouts have none of.
 */
export type LayoutState = GenericLayoutState<WorkspaceLayout, 3>
export type LayoutLoad = GenericLayoutLoad<LayoutState>
export { maxLayoutFileBytes, maxLayoutStateBytes }

const { parseLayout } = createWorkspaceLayoutSchema({
  paneIds,
  popoutPaneIds,
  paneTitles,
  maxFileBytes: maxLayoutFileBytes,
  errorPrefix: 'Invalid or unsupported workspace layout',
  minPopoutSize: { width: popoutLimits.minWidth, height: popoutLimits.minHeight }
})

export function parseWorkspaceLayout(value: unknown): WorkspaceLayout {
  return parseLayout(value)
}

/**
 * The default 5-panel workbench arrangement: Object Explorer on the left (278 px), Query editor above a tabbed
 * Results / Messages / Execution plan output group (~34% height, at least 180 px). Pure data so DockWorkspace
 * can apply a saved layout on startup without mounting and tearing down 5 default panels first.
 */
export function defaultWorkspaceLayout(width: number, height: number): WorkspaceLayout {
  const effectiveWidth = positiveLayoutSize(width) ?? 800
  const effectiveHeight = positiveLayoutSize(height) ?? 600
  const explorerWidth = Math.min(278, Math.max(200, effectiveWidth - 320))
  const rightWidth = Math.max(320, effectiveWidth - explorerWidth)
  const outputHeight = Math.min(Math.max(180, Math.round(effectiveHeight * 0.34)), Math.max(100, effectiveHeight - 180))
  const editorHeight = Math.max(180, effectiveHeight - outputHeight)
  const panel = (id: 'explorer' | 'editor' | 'results' | 'messages' | 'plan', minimumWidth = 200, minimumHeight = 100) => ({
    id,
    contentComponent: 'workbench' as const,
    title: paneTitles[id],
    renderer: 'always' as const,
    minimumWidth,
    minimumHeight
  })
  return parseWorkspaceLayout({
    grid: {
      width: effectiveWidth,
      height: effectiveHeight,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        size: effectiveHeight,
        data: [
          { type: 'leaf', size: explorerWidth, data: { id: '2', views: ['explorer'], activeView: 'explorer' } },
          {
            type: 'branch',
            size: rightWidth,
            data: [
              { type: 'leaf', size: editorHeight, data: { id: '1', views: ['editor'], activeView: 'editor' } },
              { type: 'leaf', size: outputHeight, data: { id: '3', views: ['results', 'messages', 'plan'], activeView: 'results' } }
            ]
          }
        ]
      }
    },
    panels: {
      editor: panel('editor', 320, 180),
      explorer: panel('explorer'),
      results: panel('results'),
      messages: panel('messages'),
      plan: panel('plan')
    },
    activeGroup: '1'
  })
}

const legacyPaneIds: ReadonlySet<unknown> = new Set(['explorer', 'editor', 'output'])
/**
 * A version 1 layout as version 2 reads it: its Query output panel becomes Results, Messages and Execution plan, tabbed in
 * its place (in its group, docked or floating) with Results selected, keeping its constraints. The result is then
 * validated as any version 2 layout is.
 */
export function migrateLayoutV1(value: unknown): unknown {
  // Preserve the historical migration. New optional panels open through Window or their feature toggle.
  const legacyOutputs = ['results', 'messages', 'plan'] as const
  boundedLayoutData(value, maxLayoutFileBytes)
  const copy = JSON.parse(JSON.stringify(value) ?? 'null') as Record<string, unknown> | null
  if (!copy || typeof copy !== 'object') return copy
  const group = (data: unknown) => {
    const item = data as { views?: unknown; activeView?: unknown } | undefined
    if (!item || typeof item !== 'object' || !Array.isArray(item.views)) return
    if (item.views.some(id => !legacyPaneIds.has(id))) throw new Error('Invalid or unsupported workspace layout: a version 1 layout names an unknown panel.')
    item.views = item.views.flatMap(id => id === 'output' ? [...legacyOutputs] : [id])
    if (item.activeView === 'output') item.activeView = 'results'
  }
  const node = (value: unknown): void => {
    const item = value as { type?: unknown; data?: unknown } | undefined
    if (item?.type === 'leaf') group(item.data)
    else if (item?.type === 'branch' && Array.isArray(item.data)) item.data.forEach(node)
  }
  node((copy.grid as { root?: unknown } | undefined)?.root)
  for (const floating of Array.isArray(copy.floatingGroups) ? copy.floatingGroups as ({ data?: unknown; grid?: { root?: unknown } } | null)[] : []) { group(floating?.data); node(floating?.grid?.root) }
  const panels = copy.panels as Record<string, unknown> | undefined
  if (panels && typeof panels === 'object' && Object.hasOwn(panels, 'output')) {
    const { output, ...rest } = panels, legacy = output as { id?: unknown } | null
    copy.panels = { ...rest, ...Object.fromEntries(legacyOutputs.map(id => [id, legacy && typeof legacy === 'object' ? { ...legacy, id: legacy.id === 'output' ? id : legacy.id } : legacy])) }
  }
  return copy
}

const stateParser = createLayoutStateParser({
  version: 3 as const,
  acceptedVersions: [1, 2, 3],
  fileKind: 'varia-workspace-layout' as const,
  parseLayout: parseWorkspaceLayout,
  migrateLayout: (version, layout) => version === 1 ? migrateLayoutV1(layout) : layout,
  maxStateBytes: maxLayoutStateBytes,
  maxFileBytes: maxLayoutFileBytes,
  invalidFileError: 'Invalid or unsupported Varia layout file.'
})

export const emptyLayoutState = (): LayoutState => stateParser.emptyState()
export const parseLayoutState = (value: unknown): LayoutState => stateParser.parseState(value)
export const layoutFile = (layout: WorkspaceLayout) => stateParser.formatFile(layout)
export const parseLayoutFile = (value: unknown): WorkspaceLayout => stateParser.parseFile(value)
