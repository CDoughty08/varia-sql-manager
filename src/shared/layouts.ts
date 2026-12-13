import {
  mergeHiddenPopoutLayout as mergeHiddenPopoutLayoutGeneric,
  withGroupShown as withGroupShownGeneric,
  withoutHeaderState as withoutHeaderStateGeneric
} from './dock-layout-schema'
import {
  isOutputPane, outputPaneIds, parseWorkspaceLayout,
  type OutputPaneId, type PaneId, type PopoutLayout, type WorkspaceLayout
} from './legacy-sql-layouts'

export * from './legacy-sql-layouts'

/**
 * Where an output panel goes among a group's tabs (`tabs`, without it): after the output panels that come before it in
 * Results, Messages, Execution plan, else before those that follow it; undefined (last) when the group holds none.
 */
export function outputIndex(id: OutputPaneId, tabs: readonly string[]): number | undefined {
  const order = (tab: string) => (outputPaneIds as readonly string[]).indexOf(tab)
  const before = tabs.reduce((last, tab, index) => isOutputPane(tab) && order(tab) < order(id) ? index : last, -1)
  const after = tabs.findIndex(tab => isOutputPane(tab) && order(tab) > order(id))
  return before >= 0 ? before + 1 : after >= 0 ? after : undefined
}

/**
 * Whether a dock group hides its header (its tabs), unless Window › Panel Tabs is on: a docked group with one panel does,
 * and so does a docked group of output panels only, whose own toolbar tabs between them.
 */
export function hidesHeader(group: { readonly location: string; readonly panels: readonly string[] }, panelTabs: boolean): boolean {
  return !panelTabs && group.location === 'grid' && group.panels.length > 0 && (group.panels.length === 1 || group.panels.every(isOutputPane))
}
/**
 * The panel a ⋯ menu's Dock Left/Right/Top/Bottom docks `id` beside: the editor (the explorer, for the editor), else any
 * other panel, as long as it is docked in the grid. Undefined when no other panel is docked: `id` then goes to the grid's own edge.
 */
export function dockReference<T extends { readonly id: string; readonly location: string }>(id: PaneId, panels: readonly T[]): T | undefined {
  const docked = panels.filter(panel => panel.id !== id && panel.location === 'grid')
  const preferred = id === 'editor' ? 'explorer' : 'editor'
  return docked.find(panel => panel.id === preferred) ?? docked[0]
}
export function withGroupShown(layout: WorkspaceLayout, groupId: string): WorkspaceLayout {
  return withGroupShownGeneric(layout, groupId)
}
export function withoutHeaderState(layout: WorkspaceLayout): WorkspaceLayout {
  return withoutHeaderStateGeneric(layout)
}
/** Preserves the hidden main-window SQL grid layout while updating persisted popout window snapshots. */
export function mergeHiddenPopoutLayout(current: WorkspaceLayout, popped: readonly PopoutLayout[]): WorkspaceLayout {
  return mergeHiddenPopoutLayoutGeneric(current, popped, parseWorkspaceLayout)
}
