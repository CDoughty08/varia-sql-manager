import { useCallback, useEffect, type FocusEvent } from 'react'
import type { SsisStudioService } from './SsisStudioService'

/** While the focus is in the pane, Ctrl+S and File › Save mean what is edited there, not the document tab in front. Spread the handlers on the pane's root. */
export function useSavePane(ssisStudio: SsisStudioService | undefined, paneId: 'ssis-properties-dock' | 'ssis-variables-dock') {
  const leave = useCallback(() => {
    if (ssisStudio?.getSnapshot().activePanelId === paneId) ssisStudio.setActivePanel(null)
  }, [paneId, ssisStudio])
  // Or saving would stay stuck on a pane that is gone.
  useEffect(() => leave, [leave])

  const onFocusCapture = useCallback(() => { ssisStudio?.setActivePanel(paneId) }, [paneId, ssisStudio])
  const onBlurCapture = useCallback((event: FocusEvent<HTMLElement>) => {
    const nextFocus = event.relatedTarget as HTMLElement | null
    if (nextFocus && event.currentTarget.contains(nextFocus)) return
    // The pane stays the one to save when the focus moves into a menu (File › Save) or native window chrome.
    if (!nextFocus || nextFocus.closest('[role="menubar"], [role="menu"], [role="menuitem"], .menu-bar')) return
    leave()
  }, [leave])
  return { onFocusCapture, onBlurCapture }
}
