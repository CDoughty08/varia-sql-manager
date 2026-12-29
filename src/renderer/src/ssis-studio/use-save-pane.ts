import { useCallback, useEffect, useRef, type FocusEvent } from 'react'
import { focusNowhere, isElement } from '../core/focus'
import { windowOf, windows } from '../core/windows'
import type { SsisStudioService } from './SsisStudioService'

const menuSelector = '[role="menubar"], [role="menu"], [role="menuitem"], .menu-bar'

/** While the focus is in the pane, Ctrl+S and File › Save mean what is edited there, not the document tab in front. Spread the handlers on the pane's root. */
export function useSavePane(ssisStudio: SsisStudioService | undefined, paneId: 'ssis-properties-dock' | 'ssis-variables-dock') {
  const paneRef = useRef<HTMLElement | null>(null)
  const pressedOutside = useRef(false)
  const leave = useCallback(() => {
    if (ssisStudio?.getSnapshot().activePanelId === paneId) ssisStudio.setActivePanel(null)
  }, [paneId, ssisStudio])
  // Or saving would stay stuck on a pane that is gone.
  useEffect(() => leave, [leave])

  // A blur that names no next element says nothing about where the user went: a deleted row, another application or another
  // window of the workbench. The pane is kept over it, until a press or the focus lands somewhere else.
  useEffect(() => {
    const elsewhere = (target: EventTarget | null | undefined): target is HTMLElement =>
      isElement(target) && !paneRef.current?.contains(target) && !target.closest(menuSelector)
    // On the window, so before React's own handlers: what the pane shows in a portal takes the pane back.
    const onFocusIn = (event: Event) => { if (elsewhere(event.target)) leave() }
    const bound = new Set<Window>()
    const bind = () => {
      for (const target of windows.all()) {
        if (bound.has(target)) continue
        bound.add(target)
        target.addEventListener('focusin', onFocusIn, true)
      }
    }
    bind()
    const added = windows.onDidChangeWindows(bind)
    const input = windows.onDidInput((from, event) => {
      const pane = paneRef.current
      const outside = elsewhere(event?.target)
      pressedOutside.current = false
      if (!pane || !outside) return
      const otherWindow = from !== windowOf(pane)
      if (event?.type === 'pointerdown') {
        // A press that leaves the focus in the pane, such as on a splitter, keeps it; the blur decides.
        if (otherWindow || focusNowhere(pane.ownerDocument.activeElement, pane)) leave()
        else pressedOutside.current = true
      } else if (otherWindow) leave()
    })
    return () => {
      added.dispose()
      input.dispose()
      for (const target of bound) target.removeEventListener('focusin', onFocusIn, true)
    }
  }, [leave])

  const onFocusCapture = useCallback((event: FocusEvent<HTMLElement>) => {
    paneRef.current = event.currentTarget
    ssisStudio?.setActivePanel(paneId)
  }, [paneId, ssisStudio])
  const onBlurCapture = useCallback((event: FocusEvent<HTMLElement>) => {
    const nextFocus = event.relatedTarget as HTMLElement | null
    if (nextFocus ? event.currentTarget.contains(nextFocus) || nextFocus.closest(menuSelector) : !pressedOutside.current) return
    leave()
  }, [leave])
  return { onFocusCapture, onBlurCapture }
}
