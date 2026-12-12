import {
  createLayoutStateParser,
  createWorkspaceLayoutSchema,
  positiveLayoutSize,
  type GenericLayoutState,
  type GenericWorkspaceLayout
} from './dock-layout-schema'

export const sqlPaneIds = ['explorer', 'editor'] as const
export const sqlPopoutPaneIds = ['explorer'] as const
export const sqlPaneTitles = { explorer: 'Object Explorer', editor: 'Query editor' }
export type SqlWorkspaceLayout = GenericWorkspaceLayout<typeof sqlPopoutPaneIds[number]>
export type SqlLayoutState = GenericLayoutState<SqlWorkspaceLayout, 4>

const schema = createWorkspaceLayoutSchema({
  paneIds: sqlPaneIds,
  popoutPaneIds: sqlPopoutPaneIds,
  paneTitles: sqlPaneTitles
})

export const parseSqlLayout = (value: unknown): SqlWorkspaceLayout => schema.parseLayout(value)

// Upgrade is an import operation only. A renderer save or an export must already be a v4 layout.
const parser = createLayoutStateParser({
  version: 4 as const,
  fileKind: 'varia-workspace-layout' as const,
  parseLayout: parseSqlLayout
})

export const emptySqlLayoutState = (): SqlLayoutState => parser.emptyState()
export const sqlLayoutFile = (layout: SqlWorkspaceLayout) => parser.formatFile(layout)
export function parseSqlLayoutState(value: unknown): SqlLayoutState {
  const state = parser.parseState(value)
  if (new Set(state.saved.map(saved => saved.id.toLowerCase())).size !== state.saved.length) throw new Error('Saved layout IDs must be unique.')
  return state
}

export function defaultSqlLayout(width: number, height: number): SqlWorkspaceLayout {
  const effectiveWidth = positiveLayoutSize(width) ?? 800
  const effectiveHeight = positiveLayoutSize(height) ?? 600
  const explorerWidth = Math.min(278, Math.max(200, effectiveWidth - 320))
  return parseSqlLayout({
    grid: {
      width: effectiveWidth,
      height: effectiveHeight,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        size: effectiveHeight,
        data: [
          { type: 'leaf', size: explorerWidth, data: { id: '2', views: ['explorer'], activeView: 'explorer' } },
          { type: 'leaf', size: Math.max(320, effectiveWidth - explorerWidth), data: { id: '1', views: ['editor'], activeView: 'editor' } }
        ]
      }
    },
    panels: {
      explorer: { id: 'explorer', minimumWidth: 200, minimumHeight: 100 },
      editor: { id: 'editor', minimumWidth: 320, minimumHeight: 180 }
    },
    activeGroup: '1'
  })
}
