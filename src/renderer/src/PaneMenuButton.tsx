import { useCallback, useRef } from 'react'
import { paneTitles, type PaneId } from '../../shared/layouts'
import { ssisPaneTitles, type SsisPaneId } from '../../shared/ssis-studio/layouts'
import type { WorkspaceId } from '../../shared/workspace'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { useMenuTarget } from './menus/useMenuTarget'
import Icon from './Icon'

/**
 * A panel's ⋯ button, at the right of its own header: it opens the panel's menu (Dock Left… Tab with…, Close, Panel Tabs),
 * the same menu as its dock tab, which is hidden while the panel is alone in its group.
 */
export default function PaneMenuButton({ pane, workspace = 'sql' }: { pane: PaneId | SsisPaneId; workspace?: WorkspaceId }) {
  const { menus, panes, ssisPanes } = useWorkbench()
  const button = useRef<HTMLButtonElement | null>(null)
  const title = workspace === 'ssis' ? ssisPaneTitles[pane as SsisPaneId] : paneTitles[pane as PaneId]
  const register = useMenuTarget<HTMLButtonElement>(() => ({
    kind: 'dockTab',
    pane,
    popout: workspace === 'ssis'
      ? ssisPanes.location(pane as SsisPaneId) === 'window'
      : panes.location(pane as PaneId) === 'window',
    workspace
  }))
  const ref = useCallback((element: HTMLButtonElement | null) => { button.current = element; register(element) }, [register])
  const menuFor = useServiceSnapshot(menus.menuFor)
  return <button type="button" ref={ref} className="icon-button pane-menu" data-pane-workspace={workspace} aria-label={`${title} panel menu`}
    aria-haspopup="menu" aria-expanded={!!menuFor && menuFor === button.current} title="Move or close this panel"
    // Enter and Space click with no detail: the menu then opens as the keyboard opens menus, its first item active.
    onClick={event => { menus.openForElement(event.currentTarget, { keyboard: event.detail === 0 }) }}><Icon name="ellipsis" /></button>
}
