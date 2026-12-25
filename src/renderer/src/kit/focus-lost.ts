import { useLayoutEffect, useRef, type RefObject } from 'react'
import { focusFirst } from '../core/focus'
import { nextFrame } from '../core/frame'
import { focusWhenDrawn } from '../core/modal'
import type { DocumentService } from '../services/documents'

/** For something that goes away by itself while it may hold the focus: `onFocusLost` then places the focus, which would
 *  otherwise be left on the page, where keys reach nothing. What keeps its place with nothing left to do is `idle` instead. */
export function useFocusLost<T extends HTMLElement>(onFocusLost?: () => void, idle = false): RefObject<T | null> {
  const element = useRef<T>(null)
  const latest = useRef({ onFocusLost, idle })
  latest.current = { onFocusLost, idle }
  const wasIdle = useRef(idle)
  const handOn = (page: Document, still: () => boolean) => {
    const place = () => { if (still()) latest.current.onFocusLost?.() }
    // Placing the focus may raise the window, so with another application in front it waits for the user to come back.
    if (page.hasFocus?.() === false) page.defaultView?.addEventListener('focus', place, { once: true })
    else queueMicrotask(place)
  }
  useLayoutEffect(() => {
    const mounted = element.current
    if (!mounted) return
    return () => {
      const page = mounted.ownerDocument
      if (mounted.contains(page.activeElement)) handOn(page, () => !page.activeElement || page.activeElement === page.body)
    }
  }, [])
  useLayoutEffect(() => {
    const mounted = element.current, page = mounted?.ownerDocument, became = idle && !wasIdle.current
    wasIdle.current = idle
    if (became && page && mounted.contains(page.activeElement)) handOn(page, () => latest.current.idle && mounted.contains(page.activeElement))
  }, [idle])
  return element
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
