import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'
import { focusFirst } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusWhenDrawn } from '../core/modal'
import type { DocumentService } from '../services/documents'

/** Placing the focus may raise the window, so with another application in front it waits for the user to come back. */
function whenInFront(page: Document, place: () => void): void {
  if (page.hasFocus?.() === false) page.defaultView?.addEventListener('focus', place, { once: true })
  else queueMicrotask(place)
}

/** For `parts` about to leave the page: when one of them has the focus, `place` puts it elsewhere once they are gone, unless something has it by then. */
export function handOnFrom(parts: readonly (HTMLElement | null)[], place: () => void): void {
  const page = parts.find(part => part)?.ownerDocument
  if (page && parts.some(part => part?.contains(page.activeElement))) whenInFront(page, () => { if (!page.activeElement || page.activeElement === page.body) place() })
}

/** For something that goes away by itself while it may hold the focus: `onFocusLost` then places the focus, which would
 *  otherwise be left on the page, where keys reach nothing. What keeps its place with nothing left to do is `idle` instead. */
export function useFocusLost<T extends HTMLElement>(onFocusLost?: () => void, idle = false): RefObject<T | null> {
  const element = useRef<T>(null)
  const latest = useRef({ onFocusLost, idle })
  latest.current = { onFocusLost, idle }
  const wasIdle = useRef(idle)
  useLayoutEffect(() => {
    const mounted = element.current
    if (mounted) return () => handOnFrom([mounted], () => latest.current.onFocusLost?.())
  }, [])
  useLayoutEffect(() => {
    const mounted = element.current, page = mounted?.ownerDocument, became = idle && !wasIdle.current
    wasIdle.current = idle
    if (became && page && mounted.contains(page.activeElement)) whenInFront(page, () => { if (latest.current.idle && mounted.contains(page.activeElement)) latest.current.onFocusLost?.() })
  }, [idle])
  return element
}

/** For a toolbar whose tools can become disabled while one has the focus, which the browser then drops: `handOn` places it.
 *  While `waiting`, that includes a tool that goes away and a tool's open menu, which closes. Spread the result on the toolbar. */
export function useDisabledFocus(waiting: boolean, handOn: () => void): { onFocus(event: FocusEvent<HTMLElement>): void; onBlur(event: FocusEvent<HTMLElement>): void } {
  const focused = useRef<HTMLElement | undefined>(undefined)
  const latest = useRef(handOn)
  latest.current = handOn
  // After every render: any of them may disable the tool, and the browser drops the focus only later, when it draws.
  useLayoutEffect(() => {
    const element = focused.current
    if (!element) return
    const disabled = () => element.matches(':disabled'), gone = !element.isConnected
    if (!gone && !disabled()) return
    focused.current = undefined
    if (gone && !waiting) return
    const page = element.ownerDocument
    whenInFront(page, () => {
      const active = page.activeElement
      if (active === element ? !disabled() : active && active !== page.body) return
      if (element.isConnected && !disabled()) element.focus({ preventScroll: true })
      else latest.current()
    })
  })
  return {
    // React sends a menu's focus here too, though its element is at the end of the page.
    onFocus: event => { focused.current = event.target },
    // An element keeps the focus of its page while another window is in front.
    onBlur: event => { if (event.target.ownerDocument.activeElement !== event.target) focused.current = undefined }
  }
}

/** Gives the focus a notice had to the active document. A page may have no place of its own for it, or its grid is away
 *  while it is disconnected: then to where it last was in `layer`, the SQL workspace, else to the document's tab. */
export function focusDocumentAfter(layer: () => HTMLElement | null, documents: Pick<DocumentService, 'getSnapshot' | 'focusActive'>, remembered: () => HTMLElement | undefined): void {
  const from = document.activeElement
  documents.focusActive()
  focusWhenDrawn(nextFrame, () => {
    const root = layer(), now = document.activeElement
    if (!root || now && now !== document.body && now !== from) return
    const tab = root.querySelector(`[data-tab-id="${CSS.escape(documents.getSnapshot().activeId)}"]`)?.closest<HTMLElement>('.dv-tab')
    focusFirst([remembered(), tab, ...root.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]')])
  })
}
