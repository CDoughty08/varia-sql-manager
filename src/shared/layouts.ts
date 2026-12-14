import { mergeHiddenPopoutLayout as merge, type GenericLayoutLoad, type GenericPopoutLayout } from './dock-layout-schema'
import type { SqlLayoutUpgradeReport } from './sql-layout-upgrade'
import { parseSqlLayout, sqlPaneIds, sqlPopoutPaneIds, type SqlLayoutState, type SqlWorkspaceLayout } from './sql-layouts-v4'

export {
  defaultSqlLayout as defaultWorkspaceLayout, emptySqlLayoutState as emptyLayoutState, parseSqlLayout as parseWorkspaceLayout,
  sqlPaneIds as paneIds, sqlPaneTitles as paneTitles, type SqlLayoutState as LayoutState, type SqlWorkspaceLayout as WorkspaceLayout
} from './sql-layouts-v4'
export { withoutHeaderState } from './dock-layout-schema'

export type PaneId = typeof sqlPaneIds[number]
export type PopoutPaneId = typeof sqlPopoutPaneIds[number]
export const canPopOut = (id: string): id is PopoutPaneId => (sqlPopoutPaneIds as readonly string[]).includes(id)
export interface LayoutLoad extends GenericLayoutLoad<SqlLayoutState> {
  pending?: { id: string; seed?: number; report?: SqlLayoutUpgradeReport }
}
export interface LayoutAcknowledgement { id: string; part: 'seed' | 'report' }

export function hidesHeader(group: { readonly location: string; readonly panels: readonly string[] }, panelTabs: boolean): boolean {
  return !panelTabs && group.location === 'grid' && group.panels.length === 1
}

export function dockReference<T extends { readonly id: string; readonly location: string }>(id: PaneId, panels: readonly T[]): T | undefined {
  return panels.find(panel => panel.id !== id && panel.location === 'grid')
}

/** Preserve the hidden main-window SQL grid layout while updating Explorer's popout. */
export function mergeHiddenPopoutLayout(current: SqlWorkspaceLayout, popped: readonly GenericPopoutLayout<PopoutPaneId>[]): SqlWorkspaceLayout {
  return merge(current, popped, parseSqlLayout)
}
