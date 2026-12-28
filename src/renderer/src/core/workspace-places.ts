import type { WorkspaceId } from '../../../shared/workspace'
import type { MenuService } from '../menus/MenuService'
import type { Disposable } from './types'

type Places = Partial<Record<WorkspaceId, HTMLElement>>

/**
 * Where the keyboard last was in each workspace, for switching back to it. A document tab focused only by the press that
 * opened its menu is no such place, whether or not the focus went back into the workspace from it: the next Backspace there
 * would close the tab. The last place outside the tabs is, then.
 */
export function trackWorkspacePlaces(page: Document, layerOf: (workspace: WorkspaceId) => Element | null, menus: Pick<MenuService, 'onDidLeaveTab'>): Disposable & { last(workspace: WorkspaceId): HTMLElement | undefined } {
  const places: Places = {}, outsideTabs: Places = {}
  const focused = ({ target }: FocusEvent) => {
    // A popover closes with its workspace, so its button, which had the focus before, is the place to come back to.
    if (!(target instanceof HTMLElement) || target.closest('[popover]')) return
    const workspace = (['sql', 'ssis'] as const).find(id => layerOf(id)?.contains(target))
    if (!workspace) return
    places[workspace] = target
    if (!target.closest('[data-document-tab]')) outsideTabs[workspace] = target
  }
  const left = menus.onDidLeaveTab(tab => {
    for (const workspace of ['sql', 'ssis'] as const) if (tab.contains(places[workspace] ?? null)) places[workspace] = outsideTabs[workspace]
  })
  page.addEventListener('focusin', focused, true)
  return {
    last: workspace => places[workspace],
    dispose: () => { page.removeEventListener('focusin', focused, true); left.dispose() }
  }
}
