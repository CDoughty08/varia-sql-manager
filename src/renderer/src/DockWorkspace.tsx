import { forwardRef, memo, useCallback, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import type { DockviewApi } from 'dockview-react'
import { canPopOut, defaultWorkspaceLayout, dockReference, emptyLayoutState, hidesHeader, mergeHiddenPopoutLayout, paneIds, paneTitles, parseWorkspaceLayout, withoutHeaderState, type LayoutState, type PaneId, type PopoutPaneId, type WorkspaceLayout } from '../../shared/layouts'
import type { SqlLayoutUpgradeReport } from '../../shared/sql-layout-upgrade'
import { focusToReturn } from './core/focus'
import type { DockSide } from './contributions/shell'
import { useWorkbench } from './core/WorkbenchContext'
import DockShell, { type PanelPlacementDefaults, type ReturnLocation, type WorkspaceShellHandle } from './dock/DockShell'
import { applyLayoutUpgrade, LayoutUpgradeDetails } from './dock/LayoutUpgrade'
import type { PaneLocation } from './services/panes'

export interface WorkspaceHandle {
  manage(mode?: 'save' | 'load'): void
  reset(): void
  /** Shows a pane, and with `focus` moves keyboard focus into it; `raise` (or `focus`) brings a popout window that holds it to the front,
   *  and `raiseInactive` brings it to the top without activating it, so keyboard focus stays where it is. */
  reveal(id: PaneId, options?: { focus?: boolean; raise?: boolean; raiseInactive?: boolean }): void
  /** Closes a panel as its × does, remembering where it was docked. */
  close(id: PaneId): void
  location(id: PaneId): PaneLocation
  /** Moves a panel into a new OS window of its own (Move into New Window); the query editor stays in the main window. */
  moveToWindow(id: PaneId): void
  /** Docks a popped-out panel back in the main window, where it was before it popped out. */
  moveToMainWindow(id: PaneId): void
  /** Docks a panel at a side of the query editor (of Object Explorer, for the editor itself). */
  dockAt(id: PaneId, side: DockSide): void
  /** Moves a panel into another panel's group, as a tab beside it. */
  tabWith(id: PaneId, other: PaneId): void
  /**
   * Writes the layout now. With `closing` it is the window's last write before it closes: popout windows that close after
   * it (a quit closes every window, in any order) leave the saved layout as it is, unless `closeCancelled` follows.
   */
  flush(closing?: boolean): Promise<void>
  /** The close that `flush(true)` prepared for did not happen: panels whose windows closed meanwhile dock back. */
  closeCancelled(): void
}

export type DockWorkspaceProps = Record<PaneId, ReactNode> & {
  /** True while this Dockview root is hidden behind another workspace (SSIS Studio): suppresses layout persistence and marks docked panes hidden while keeping popout windows active. */
  readonly hidden?: boolean
}

const emptyActionPanes = ['editor', 'explorer'] as const

const DockWorkspace = forwardRef<WorkspaceHandle, DockWorkspaceProps>(function DockWorkspace({ hidden = false, ...panes }, ref) {
  const workbench = useWorkbench()
  const { panes: shown } = workbench
  const shellRef = useRef<WorkspaceShellHandle<PaneId> | null>(null)
  const [details, setDetails] = useState<{ report: SqlLayoutUpgradeReport; previousFocus: HTMLElement | null }>()

  async function loadLayouts() {
    const result = await window.varia.loadLayouts()
    if (result.ok && shellRef.current) {
      applyLayoutUpgrade(workbench, result.value, report => setDetails({ report, previousFocus: focusToReturn() }))
    }
    return result
  }

  useImperativeHandle(ref, () => ({
    manage: mode => shellRef.current?.manage(mode),
    reset: () => shellRef.current?.reset(),
    reveal: (id, options) => shellRef.current?.reveal(id, options),
    close: id => shellRef.current?.close(id),
    location: id => shellRef.current?.location(id) ?? 'closed',
    moveToWindow: id => shellRef.current?.moveToWindow(id),
    moveToMainWindow: id => shellRef.current?.moveToMainWindow(id),
    dockAt: (id, side) => shellRef.current?.dockAt(id, side),
    tabWith: (id, other) => shellRef.current?.tabWith(id, other),
    flush: closingNow => shellRef.current?.flush(closingNow) ?? Promise.resolve(),
    closeCancelled: () => shellRef.current?.closeCancelled()
  }))

  const panelDefaults = useCallback((id: PaneId, api: DockviewApi, previous?: ReturnLocation<PaneId>): PanelPlacementDefaults => {
    const preferred = previous?.reference && api.getPanel(previous.reference)
    const explorer = api.getPanel('explorer')
    const fillEditor = id === 'editor' && !previous && explorer?.api.location.type === 'grid' && Math.abs(explorer.group.api.width - api.width) < 2
    const reference = preferred || api.panels.find(item => item.api.location.type === 'grid')
    const direction = previous?.position === 'center' ? 'within' as const
      : previous?.position === 'top' ? 'above' as const
        : previous?.position === 'bottom' ? 'below' as const
          : previous?.position ?? (id === 'explorer' ? 'left' as const : 'right' as const)
    const index = reference && direction === 'within' && previous?.index !== undefined ? Math.min(previous.index, reference.group.panels.length) : undefined
    return {
      minimumWidth: id === 'editor' ? 320 : 200,
      minimumHeight: id === 'editor' ? 180 : 100,
      initialWidth: previous?.width ?? (id === 'explorer' ? 278 : undefined),
      initialHeight: previous?.height,
      position: reference ? { referencePanel: reference.id, direction, ...index !== undefined ? { index } : {} } : undefined,
      afterAdd: () => { if (fillEditor) explorer?.api.setSize({ width: 278 }) }
    }
  }, [])

  return <>
    <DockShell<PaneId, PopoutPaneId, WorkspaceLayout, LayoutState>
      ref={shellRef}
      workspace="sql"
      rootClass="workbench dock-shell"
      dockClassName="dock-workbench"
      paneIds={paneIds}
      paneTitles={paneTitles}
      canPopOut={canPopOut}
      emptyActionPanes={emptyActionPanes}
      layoutManagerTitle="Workspace layouts"
      layoutManagerPlaceholder="e.g. Query analysis"
      hidden={hidden}
      panes={panes}
      emptyState={emptyLayoutState}
      defaultLayout={defaultWorkspaceLayout}
      parseLayout={parseWorkspaceLayout}
      withoutHeaderState={withoutHeaderState}
      mergeHiddenPopoutLayout={mergeHiddenPopoutLayout}
      hidesHeader={hidesHeader}
      dockReference={dockReference}
      loadLayouts={loadLayouts}
      saveLayouts={next => window.varia.saveLayouts(next)}
      importLayout={() => window.varia.importLayout()}
      exportLayout={layout => window.varia.exportLayout(layout)}
      panelDefaults={panelDefaults}
      onPublishVisibility={(_api, { showing, selected, location }) => {
        const each = <T,>(read: (id: PaneId) => T) => ({ editor: read('editor'), explorer: read('explorer') })
        shown.set(each(showing), each(location), selected('editor'))
      }}
    />
    {details && <LayoutUpgradeDetails {...details} close={() => setDetails(undefined)} />}
  </>
})

export default memo(DockWorkspace)
