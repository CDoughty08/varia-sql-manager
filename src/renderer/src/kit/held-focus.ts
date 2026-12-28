import { useEffect, useLayoutEffect, useRef, type FocusEvent } from 'react'
import { windows } from '../core/windows'
import type { DocumentService } from '../services/documents'

/**
 * Keeps the keyboard focus in part of a document while a save or a read turns its controls off, draws them anew or takes them away, each of
 * which drops the focus to the page: the control has it back once it can take it again, or the one drawn in its place (by its id), or else
 * `fallback`, which names nothing while a read may still bring it. While the control is off, `meanwhile` has the focus where it names a button (a
 * run's Stop). Someone who has gone elsewhere meanwhile is left there. Spread the handlers on the root.
 */
export function useHeldFocus(root: { readonly current: HTMLElement | null }, fallback: () => HTMLElement | null | undefined, meanwhile?: () => HTMLElement | null | undefined): {
  readonly onFocusCapture: (event: FocusEvent<HTMLElement>) => void
  readonly onBlurCapture: (event: FocusEvent<HTMLElement>) => void
} {
  const last = useRef<HTMLElement | null>(null)
  const dropped = useRef(false)
  const standIn = useRef<HTMLElement | null>(null)
  // After every render, as each may turn a control off, on, or take it away, and after the effects of what it holds: a list that puts the focus on
  // the row in a gone one's place knows better.
  useEffect(() => {
    const element = last.current, doc = root.current?.ownerDocument
    if (!element || !doc) return
    if (!element.isConnected || element.matches(':disabled')) dropped.current = true
    if (!dropped.current) return
    const active = doc.activeElement
    if (active && active !== doc.body && active !== element && active !== standIn.current) { last.current = null; dropped.current = false; standIn.current = null; return }
    const back = element.isConnected ? element : (element.id ? root.current?.querySelector<HTMLElement>(`#${CSS.escape(element.id)}`) : undefined) ?? fallback()
    if (!back) return
    if (back.matches(':disabled')) {
      const next = active && active === standIn.current ? undefined : meanwhile?.()
      if (!next || next.matches(':disabled')) return
      standIn.current = next
      next.focus({ preventScroll: true })
      return
    }
    dropped.current = false
    standIn.current = null
    if (active !== back) back.focus({ preventScroll: true })
  })
  return {
    onFocusCapture: event => {
      const target = event.target as HTMLElement, stand = standIn.current
      if (target === stand) return
      // The header passes the focus of its Stop on to the button in its place, which then stands in for the control too.
      if (stand && !stand.isConnected && target.closest('.document-actions')) { standIn.current = target; return }
      last.current = target
      dropped.current = false
      standIn.current = null
    },
    onBlurCapture: event => {
      const left = event.target as HTMLElement
      // The control just turned off still has the focus until the stand-in takes it.
      if (event.relatedTarget && event.relatedTarget === standIn.current) return
      // A window that loses the focus keeps its active element, and a control turned off or removed did not give the focus up.
      if (event.relatedTarget || (left.isConnected && !left.matches(':disabled') && left.ownerDocument.activeElement !== left)) { last.current = null; standIn.current = null }
    }
  }
}

/**
 * For a button that opens a part in its own place, or closes the part it is in, and goes with it: call the result with where the focus belongs once
 * the change is drawn. Without it `useHeldFocus` finds the button gone and falls back to somewhere above the part. The component that calls this
 * outlives the button.
 */
export function useFocusNext(): (find: () => HTMLElement | null | undefined) => void {
  const next = useRef<(() => HTMLElement | null | undefined) | undefined>(undefined)
  useEffect(() => {
    const target = next.current?.()
    next.current = undefined
    if (target && !target.matches(':disabled')) target.focus()
  })
  return find => { next.current = find }
}

/**
 * For a document that opens before its first read, with the focus on a tab or a header button until then: the document puts it where it belongs
 * once `read`, unless the user has pressed something meanwhile or is in another document. Its window stays where it is, behind another application too.
 */
export function useFocusWhenRead(documents: Pick<DocumentService, 'focusAfterRead'>, documentId: string, read: boolean): void {
  const waiting = useRef<number | undefined>(read ? undefined : windows.inputRevision)
  useLayoutEffect(() => {
    if (!read || waiting.current === undefined) return
    const untouched = waiting.current === windows.inputRevision
    waiting.current = undefined
    if (untouched) documents.focusAfterRead(documentId)
  }, [documentId, documents, read])
}
