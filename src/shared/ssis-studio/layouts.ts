import {
  boundedLayoutData,
  createLayoutStateParser,
  createWorkspaceLayoutSchema,
  maxLayoutFileBytes,
  maxLayoutStateBytes,
  mergeHiddenPopoutLayout as mergeHiddenPopoutLayoutGeneric,
  positiveLayoutSize,
  withoutHeaderState as withoutHeaderStateGeneric,
  type GenericLayoutLoad,
  type GenericLayoutState,
  type GenericPopoutLayout,
  type GenericSavedLayout,
  type GenericWorkspaceLayout
} from '../dock-layout-schema'

export const ssisPaneIds = ['solutionExplorer', 'editor', 'variables', 'search', 'properties', 'columnLineage'] as const
export type SsisPaneId = typeof ssisPaneIds[number]
export const isSsisPaneId = (id: string): id is SsisPaneId => (ssisPaneIds as readonly string[]).includes(id)

export const ssisPopoutPaneIds = ['solutionExplorer', 'variables', 'search', 'properties', 'columnLineage'] as const
export type SsisPopoutPaneId = typeof ssisPopoutPaneIds[number]
export const isSsisPopoutPane = (id: string): id is SsisPopoutPaneId => (ssisPopoutPaneIds as readonly string[]).includes(id)

export const ssisPaneTitles: Record<SsisPaneId, string> = {
  solutionExplorer: 'Solution Explorer',
  editor: 'SSIS Editor',
  variables: 'Variables',
  search: 'Find in Solution',
  properties: 'Properties',
  columnLineage: 'Column Lineage'
}

/** Right-dock tool panes: Properties and Column Lineage tab together and can be dragged apart, split or popped out. */
export const ssisRightDockPanes: readonly SsisPaneId[] = ['properties', 'columnLineage']
export const ssisRightDockWidth = 332
export const ssisRightDockMinWidth = 260
/** Below this width the default layout leaves Properties closed so the editor keeps at least 320 px. */
export const ssisRightDockMinViewport = 860

export type SsisPopoutLayout = GenericPopoutLayout<SsisPopoutPaneId>
export type SsisWorkspaceLayout = GenericWorkspaceLayout<SsisPopoutPaneId>
export type SsisSavedLayout = GenericSavedLayout<SsisWorkspaceLayout>
export interface SsisLayoutState extends GenericLayoutState<SsisWorkspaceLayout, 1> {
  /** An automatic Start Page snapshot still owes the first workspace its Properties pane. */
  readonly deferProperties?: true
}
export type SsisLayoutLoad = GenericLayoutLoad<SsisLayoutState>

const { parseLayout } = createWorkspaceLayoutSchema({
  paneIds: ssisPaneIds,
  popoutPaneIds: ssisPopoutPaneIds,
  paneTitles: ssisPaneTitles,
  maxFileBytes: maxLayoutFileBytes,
  errorPrefix: 'Invalid or unsupported SSIS Studio layout'
})

export function parseSsisLayout(value: unknown): SsisWorkspaceLayout {
  return parseLayout(value)
}

const stateParser = createLayoutStateParser({
  version: 1 as const,
  fileKind: 'varia-ssis-layout' as const,
  parseLayout: parseSsisLayout,
  maxStateBytes: maxLayoutStateBytes,
  maxFileBytes: maxLayoutFileBytes,
  invalidFileError: 'Invalid or unsupported Varia SSIS Studio layout file.'
})

export const emptySsisLayoutState = (): SsisLayoutState => stateParser.emptyState()
export function parseSsisLayoutState(value: unknown): SsisLayoutState {
  // Only the last session can defer Properties. Named layouts and exported files always describe an explicit choice.
  if (value && typeof value === 'object' && 'deferProperties' in value && value.deferProperties === true) {
    boundedLayoutData(value, maxLayoutStateBytes)
    const { deferProperties, ...state } = value
    return { ...stateParser.parseState(state), deferProperties }
  }
  return stateParser.parseState(value)
}
export const ssisLayoutFile = (layout: SsisWorkspaceLayout) => stateParser.formatFile(layout)
export const parseSsisLayoutFile = (value: unknown): SsisWorkspaceLayout => stateParser.parseFile(value)

/**
 * Default SSIS Studio outer layout: Solution Explorer on the left (278 px) and SSIS Editor in the centre.
 * On an empty Start Page, Properties stays closed until a solution or package opens (or the user opens it from the
 * Window menu). Passing `includeProperties: true` docks Properties on the right (332 px) when the window is at least
 * 860 px wide. Variables and Find in Solution open on demand below the editor (240 px); Column Lineage opens as a tab
 * beside Properties. Saved layouts are left as they are.
 */
export function defaultSsisLayout(
  width: number,
  height: number,
  options?: { readonly includeProperties?: boolean }
): SsisWorkspaceLayout {
  const effectiveWidth = positiveLayoutSize(width) ?? 800
  const effectiveHeight = positiveLayoutSize(height) ?? 600
  const explorerWidth = Math.min(278, Math.max(200, effectiveWidth - 320))
  const withProperties = Boolean(options?.includeProperties) && effectiveWidth >= ssisRightDockMinViewport
  const propertiesWidth = withProperties ? ssisRightDockWidth : 0
  const editorWidth = Math.max(320, effectiveWidth - explorerWidth - propertiesWidth)
  return parseSsisLayout({
    grid: {
      width: effectiveWidth,
      height: effectiveHeight,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        size: effectiveHeight,
        data: [
          { type: 'leaf', size: explorerWidth, data: { id: '2', views: ['solutionExplorer'], activeView: 'solutionExplorer' } },
          { type: 'leaf', size: editorWidth, data: { id: '1', views: ['editor'], activeView: 'editor' } },
          ...(withProperties ? [{ type: 'leaf', size: propertiesWidth, data: { id: '3', views: ['properties'], activeView: 'properties' } }] : [])
        ]
      }
    },
    panels: {
      editor: {
        id: 'editor',
        contentComponent: 'workbench',
        title: ssisPaneTitles.editor,
        renderer: 'always',
        minimumWidth: 320,
        minimumHeight: 180
      },
      solutionExplorer: {
        id: 'solutionExplorer',
        contentComponent: 'workbench',
        title: ssisPaneTitles.solutionExplorer,
        renderer: 'always',
        minimumWidth: 200,
        minimumHeight: 100
      },
      ...(withProperties ? {
        properties: {
          id: 'properties',
          contentComponent: 'workbench',
          title: ssisPaneTitles.properties,
          renderer: 'always',
          minimumWidth: ssisRightDockMinWidth,
          minimumHeight: 100
        }
      } : {})
    },
    activeGroup: '1'
  })
}

/** Single-panel docked outer groups hide their tab header unless Window › Panel Tabs is enabled. */
export function ssisHidesHeader(group: { readonly location: string; readonly panels: readonly string[] }, panelTabs: boolean): boolean {
  return !panelTabs && group.location === 'grid' && group.panels.length === 1
}

export function ssisDockReference<T extends { readonly id: string; readonly location: string }>(id: SsisPaneId, panels: readonly T[]): T | undefined {
  const docked = panels.filter(panel => panel.id !== id && panel.location === 'grid')
  const peer: SsisPaneId | undefined = id === 'properties' ? 'columnLineage' : id === 'columnLineage' ? 'properties' : undefined
  const preferred = id === 'editor' ? 'solutionExplorer' : 'editor'
  return (peer ? docked.find(panel => panel.id === peer) : undefined) ?? docked.find(panel => panel.id === preferred) ?? docked[0]
}

export function withoutSsisHeaderState(layout: SsisWorkspaceLayout): SsisWorkspaceLayout {
  return withoutHeaderStateGeneric(layout)
}

export function mergeHiddenSsisPopoutLayout(current: SsisWorkspaceLayout, popped: readonly SsisPopoutLayout[]): SsisWorkspaceLayout {
  return mergeHiddenPopoutLayoutGeneric(current, popped, parseSsisLayout)
}
