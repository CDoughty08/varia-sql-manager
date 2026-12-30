import { useEffect, useId, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { focusHeld } from '../core/modal'
import { useWorkbench } from '../core/WorkbenchContext'
import { panelTarget, panelUsed } from './focus'

/**
 * Where focus goes once a panel opened from a catalog toolbar has closed: closing unmounts what had focus, so it returns to
 * the button that opened the panel, or to the toolbar while a write or read has that button disabled (and on to the button
 * once it is enabled again), never to the page's body.
 */
export function usePanelToolbar(open: boolean, ready: boolean) {
  const barRef = useRef<HTMLDivElement>(null), triggerRef = useRef<HTMLButtonElement | null>(null)
  const wasOpen = useRef(open)
  useEffect(() => {
    const active = (barRef.current?.ownerDocument ?? window.document).activeElement
    const lost = !active || active === active.ownerDocument.body || !active.isConnected
    const trigger = triggerRef.current && !triggerRef.current.disabled ? triggerRef.current : undefined
    if (wasOpen.current && !open && lost) (trigger ?? barRef.current)?.focus()
    else if (!open && ready && active === barRef.current) trigger?.focus()
    wasOpen.current = open
  }, [open, ready])
  /** The button for a panel that the menu or the palette opened, marked with `data-opens`. */
  const opener = (panel: string) => barRef.current?.querySelector<HTMLButtonElement>(`[data-opens="${panel}"]`) ?? null
  return { barRef, triggerRef, opener }
}

/**
 * Shows a panel whole and puts focus in it when the user is in its document (its toolbar opened it) or nowhere. A command
 * from elsewhere (the tree's menu, the palette) shows the document, whose focus goes to the panel (ssisFocuser): a panel that
 * opens once a slow read ends must not take the keys from the palette, the tree or another document.
 */
export function usePanelFocus(documentId: string, opened: unknown) {
  const { documents } = useWorkbench()
  const panelRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    const used = () => panelUsed(panel)
    panel.addEventListener('focusin', used)
    return () => panel.removeEventListener('focusin', used)
  }, [])
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    panelUsed(panel)
    // A sticky toolbar can wrap in a narrow document. Leave its full height clear when revealing the form.
    const toolbar = panel.previousElementSibling
    if (toolbar?.hasAttribute('data-sticky-toolbar')) panel.style.scrollMarginTop = `${toolbar.getBoundingClientRect().height}px`
    const column = panel.closest('.document-sections')
    const tall = column && panel.getBoundingClientRect().height > column.clientHeight
    panel.scrollIntoView?.({ block: tall ? 'start' : 'nearest' })
    const active = panel.ownerDocument.activeElement, nowhere = !active || active === panel.ownerDocument.body
    if (focusHeld() || !(nowhere ? documents.getSnapshot().activeId === documentId : panel.closest('[data-document-frame]')?.contains(active))) return
    panelTarget(panel)?.focus({ preventScroll: true })
  // Only opening moves focus: a render while the user types never does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents, documentId, opened])
  return panelRef
}

/**
 * A held Enter repeats into whatever takes focus next: a form just opened, which it would submit unread, or the button a
 * closing form gives focus back to, which it would press again. Only a fresh press acts in a catalog toolbar, form or question.
 */
export const freshEnterOnly = {
  onKeyDownCapture: (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !event.repeat) return
    event.preventDefault()
    event.stopPropagation()
  }
}

const closeOnEscape = (onClose: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  onClose()
}

interface PanelProps {
  readonly documentId: string
  /** The panel's name for assistive technology. */
  readonly label: string
  /** Changes each time a command opens the panel, so choosing its command again brings focus back into it. */
  readonly opened: unknown
  readonly onClose: () => void
  readonly onSubmit: () => void
  readonly submitLabel: string
  readonly submitDisabled: boolean
  readonly children: ReactNode
}

/**
 * A form a catalog toolbar opens in place (Add variable, New environment, Edit binding): the first field takes focus, Enter
 * submits, and Escape closes it. Its owner keeps what was typed when its command is chosen again for the same object.
 */
export function CatalogPanel({ documentId, label, title, opened, onClose, onSubmit, submitLabel, submitDisabled, cancelDisabled, children }: PanelProps & { readonly title: ReactNode; readonly cancelDisabled?: boolean }) {
  const panelRef = usePanelFocus(documentId, opened)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (submitDisabled) return
    // The write disables the submit button, which would drop its focus to the page's body.
    const panel = panelRef.current
    if (panel?.ownerDocument.activeElement?.matches('button')) panelTarget(panel)?.focus({ preventScroll: true })
    onSubmit()
  }
  return <form ref={element => { panelRef.current = element }} className="ssis-references-panel" data-catalog-panel role="group" aria-label={label} noValidate autoComplete="off"
    onSubmit={submit} onKeyDown={closeOnEscape(onClose)} {...freshEnterOnly}>
    <h3>{title}</h3>
    {children}
    <div className="ssis-references-actions">
      <button type="submit" className="primary" disabled={submitDisabled}>{submitLabel}</button>
      <button type="button" disabled={cancelDisabled} onClick={onClose}>Cancel</button>
    </div>
  </form>
}

/** A question before something a catalog cannot give back. The safe answer has focus, so a stray Enter changes nothing. */
export function CatalogQuestion({ documentId, label, opened, onClose, onSubmit, submitLabel, submitDisabled, children }: PanelProps) {
  const textId = useId(), cancelRef = useRef<HTMLButtonElement>(null)
  const panelRef = usePanelFocus(documentId, opened)
  return <div ref={element => { panelRef.current = element }} className="ssis-confirm ssis-references-remove" data-catalog-panel role="alertdialog" aria-label={label} aria-describedby={textId}
    onKeyDown={closeOnEscape(onClose)} {...freshEnterOnly}>
    <div id={textId}>{children}</div>
    <button type="button" className="danger" disabled={submitDisabled} onClick={() => { cancelRef.current?.focus({ preventScroll: true }); onSubmit() }}>{submitLabel}</button>
    <button type="button" ref={cancelRef} data-safe-answer onClick={onClose}>Cancel</button>
  </div>
}
