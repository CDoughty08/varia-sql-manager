import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react'
import type { DockviewApi } from 'dockview-react'
import { canPopOut, defaultWorkspaceLayout, dockReference, emptyLayoutState, hidesHeader, isOutputPane, mergeHiddenPopoutLayout, outputIndex, outputPaneIds, paneIds, paneTitles, parseWorkspaceLayout, withoutHeaderState, type LayoutState, type OutputPaneId, type PaneId, type PopoutPaneId, type WorkspaceLayout } from '../../shared/layouts'
import type { DockSide } from './contributions/shell'
import { useWorkbench } from './core/WorkbenchContext'
import DockShell, { type PanelPlacementDefaults, type ReturnLocation, type WorkspaceShellHandle } from './dock/DockShell'
import { documentPage } from './live/LiveService'
import { OutputYield } from './output-yield'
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
   * Shows the query output: `view`'s panel if it is open, else an output panel already showing, else one open; with every
   * output panel closed, it reopens the ones Ctrl+R hid (all three, if it hid none).
   */
  revealOutput(view: OutputPaneId | undefined, options?: { focus?: boolean }): void
  /** SSMS's Ctrl+R: closes every open output panel while one shows, else reveals the output. */
  toggleOutput(view: OutputPaneId | undefined): 'hidden' | 'shown'
  /**
   * Whether the active document is one that is not a query, which takes the output's space: the output group docked below
   * the query editor hides, and shows again at its size once a query is active (`OutputYield`). Called when it changes.
   */
  yieldOutput(yielding: boolean): void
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

const DockWorkspace = forwardRef<WorkspaceHandle, DockWorkspaceProps>(function DockWorkspace({ hidden = false, ...panes }, ref) {
  const workbench = useWorkbench()
  const { panes: shown, results, documents } = workbench
  const shellRef = useRef<WorkspaceShellHandle<PaneId> | null>(null)
  const hiddenOutput = useRef<{ ids: OutputPaneId[]; shown: OutputPaneId[] } | null>(null)
  const [outputYield] = useState(() => new OutputYield())
  const yieldWanted = useRef(false)
  const [resultsDocument, setResultsDocument] = useState<Document>()

  const syncYield = useCallback(() => {
    const shell = shellRef.current
    const api = shell?.getApi()
    if (!api || !shell?.isReady()) return
    if (!yieldWanted.current) { outputYield.restore(api); return }
    const group = outputYield.yieldSpace(api)
    if (group?.element.contains(document.activeElement)) workbench.documents.focusActive()
  }, [outputYield, workbench.documents])

  const selectOutput = useCallback((id: OutputPaneId) => {
    const shell = shellRef.current
    if (!shell) return
    const record = shell.popoutRecordOf(id)
    if (record) {
      if (isOutputPane(record.active)) shell.selectInPopout(record.id, id)
      return
    }
    const api = shell.getApi()
    const panel = api?.getPanel(id), current = panel?.group.activePanel
    if (!api || !panel || !current || current.id === id || !isOutputPane(current.id)) return
    panel.group.model.openPanel(panel, { skipSetGroupActive: true })
    shell.publishVisibility()
    shell.notifyChanged()
  }, [])

  useEffect(() => {
    const selector = shown.bindSelector(selectOutput, id => {
      const owner = shellRef.current?.popoutRecordOf(id)?.window
      return owner ? !owner.closed && owner.document.visibilityState === 'visible' : !workbench.live.pageHidden() && !workbench.live.workspaceHidden()
    })
    return () => { selector.dispose() }
  }, [shown, selectOutput, workbench.live])

  // Compare and Match require Results on screen. Minimize and restore can leave both focus and dock state unchanged.
  useEffect(() => {
    const page = resultsDocument ? documentPage(resultsDocument) : workbench.live.page
    const refresh = () => {
      shown.resultsVisibilityChanged()
      workbench.commands.notifyWorkspaceChanged()
    }
    const stop = page.subscribe(refresh)
    // The new owner may already have changed visibility before the subscription moved.
    refresh()
    return stop
  }, [resultsDocument, shown, workbench.live, workbench.commands])

  function revealOutput(view: OutputPaneId | undefined, options?: { focus?: boolean }) {
    const shell = shellRef.current
    const api = shell?.getApi()
    if (!shell || !api || !shell.isReady()) { shell?.reveal(view ?? 'results', options); return }
    if (view && shell.location(view) !== 'closed') { shell.reveal(view, options); return }
    const open = outputPaneIds.filter(id => shell.location(id) !== 'closed')
    const target = open.find(id => shell.isShowing(id)) ?? open[0]
    if (target) { hiddenOutput.current = null; shell.reveal(target, options); return }
    const hiddenNow = hiddenOutput.current
    hiddenOutput.current = null
    for (const id of [...hiddenNow?.ids ?? outputPaneIds.filter(id => id !== 'statistics')].reverse()) shell.reveal(id)
    for (const id of hiddenNow?.shown ?? []) selectOutput(id)
    const shownTarget = view && api.getPanel(view) ? view : (hiddenNow?.shown[0] ?? 'results')
    if (api.getPanel(shownTarget)) shell.reveal(shownTarget, options)
  }

  function toggleOutput(view: OutputPaneId | undefined): 'hidden' | 'shown' {
    const shell = shellRef.current
    const api = shell?.getApi()
    if (!shell || !api || !outputPaneIds.some(id => shell.isShowing(id) && !shell.popoutRecordOf(id))) { revealOutput(view); return 'shown' }
    outputYield.restore(api)
    const ids = outputPaneIds.filter(id => api.getPanel(id)), shownIds = ids.filter(id => api.getPanel(id)!.group.activePanel?.id === id)
    for (const id of ids) shell.close(id)
    hiddenOutput.current = { ids, shown: shownIds }
    return 'hidden'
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
    revealOutput,
    toggleOutput,
    yieldOutput: yielding => { yieldWanted.current = yielding; syncYield() },
    flush: closingNow => shellRef.current?.flush(closingNow) ?? Promise.resolve(),
    closeCancelled: () => shellRef.current?.closeCancelled()
  }))

  const panelDefaults = useCallback((id: PaneId, api: DockviewApi, previous?: ReturnLocation<PaneId>): PanelPlacementDefaults => {
    const preferred = previous?.reference && api.getPanel(previous.reference)
    const explorer = api.getPanel('explorer')
    const fillEditor = id === 'editor' && !previous && explorer?.api.location.type === 'grid' && Math.abs(explorer.group.api.width - api.width) < 2
    const outputPeer = !preferred && isOutputPane(id) ? outputPaneIds.map(other => api.getPanel(other)).find(other => other?.api.location.type === 'grid') : undefined
    const reference = preferred || outputPeer || api.getPanel('editor') || api.panels.find(item => item.api.location.type === 'grid')
    const direction = outputPeer || previous?.position === 'center' ? 'within' as const
      : previous?.position === 'top' ? 'above' as const
        : previous?.position === 'bottom' ? 'below' as const
          : previous?.position ?? (id === 'explorer' ? 'left' as const : isOutputPane(id) ? 'below' as const : 'right' as const)
    const index = !reference || direction !== 'within' ? undefined
      : previous?.index !== undefined ? Math.min(previous.index, reference.group.panels.length)
        : outputPeer && isOutputPane(id) ? outputIndex(id, reference.group.panels.map(item => item.id)) : undefined
    return {
      minimumWidth: id === 'editor' ? 320 : 200,
      minimumHeight: id === 'editor' ? 180 : 100,
      initialWidth: previous?.width ?? (id === 'explorer' ? 278 : undefined),
      initialHeight: previous?.height ?? (isOutputPane(id) ? 240 : undefined),
      position: reference ? { referencePanel: reference.id, direction, ...index !== undefined ? { index } : {} } : undefined,
      afterAdd: () => { if (fillEditor) explorer?.api.setSize({ width: 278 }) }
    }
  }, [])

  const onTabOrPopoutSelect = useCallback((id: PaneId) => {
    const tabId = documents.getSnapshot().activeId
    if (isOutputPane(id) && tabId) results.setView(tabId, id)
  }, [documents, results])

  return <DockShell<PaneId, PopoutPaneId, WorkspaceLayout, LayoutState>
    ref={shellRef}
    workspace="sql"
    rootClass="workbench dock-shell"
    dockClassName="dock-workbench"
    paneIds={paneIds}
    paneTitles={paneTitles}
    canPopOut={canPopOut}
    emptyActionLabel="Open Query editor"
    emptyActionPane="editor"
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
    loadLayouts={() => window.varia.loadLayouts()}
    saveLayouts={next => window.varia.saveLayouts(next)}
    importLayout={() => window.varia.importLayout()}
    exportLayout={layout => window.varia.exportLayout(layout)}
    panelDefaults={panelDefaults}
    tabIndexFor={(id, targetPanels) => isOutputPane(id) ? outputIndex(id, targetPanels) : undefined}
    onTabClick={onTabOrPopoutSelect}
    onPopoutSelect={onTabOrPopoutSelect}
    onPublishVisibility={(api, { showing, selected, location, recordOf }) => {
      const peers = (id: OutputPaneId) => recordOf(id) ? [id] : api.getPanel(id)?.group.panels.map(panel => panel.id).filter(isOutputPane) ?? []
      const each = <T,>(read: (id: PaneId) => T) => Object.fromEntries(paneIds.map(id => [id, read(id)])) as Record<PaneId, T>
      setResultsDocument(recordOf('results')?.window.document)
      shown.set(each(showing), each(location), { results: peers('results'), messages: peers('messages'), plan: peers('plan'), statistics: peers('statistics') },
        { editor: selected('editor'), plan: selected('plan'), planPage: recordOf('plan')?.window.document })
    }}
    beforeApply={api => outputYield.restore(api)}
    afterApply={() => syncYield()}
    onSnapshot={layout => outputYield.saved(layout)}
    onLayoutChange={api => outputYield.check(api)}
    onRevealPanel={panel => outputYield.release(panel.group.id)}
    onRestored={() => syncYield()}
  />
})

export default memo(DockWorkspace)
