import { useEffect, useId, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { useWorkbench } from '../core/WorkbenchContext'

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
  return { barRef, triggerRef }
}

/** Shows a panel whole and puts focus in it, unless the user has moved to another document while this one was being read. */
function usePanelFocus(documentId: string, opened: unknown, target: (panel: HTMLElement) => HTMLElement | null | undefined) {
  const { documents } = useWorkbench()
  const panelRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    panel.scrollIntoView?.({ block: 'nearest' })
    const frame = panel.closest('[data-document-frame]')
    if (documents.getSnapshot().activeId !== documentId && !frame?.contains(panel.ownerDocument.activeElement)) return
    target(panel)?.focus({ preventScroll: true })
  // Only opening moves focus: a render while the user types never does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents, documentId, opened])
  return panelRef
}

/** The panel's first control; a radio group is entered on its chosen option, as Tab enters it. */
function firstField(panel: HTMLElement): HTMLElement | null {
  const field = panel.querySelector<HTMLElement>(':is(input, select, textarea):not(:disabled)')
  return field?.matches('[type="radio"]') ? panel.querySelector<HTMLElement>('input[type="radio"]:checked') ?? field : field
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
 * submits, and Escape closes it.
 */
export function CatalogPanel({ documentId, label, title, opened, onClose, onSubmit, submitLabel, submitDisabled, cancelDisabled, children }: PanelProps & { readonly title: ReactNode; readonly cancelDisabled?: boolean }) {
  const panelRef = usePanelFocus(documentId, opened, firstField)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (submitDisabled) return
    // The write disables the submit button, which would drop its focus to the page's body.
    const panel = panelRef.current
    if (panel?.ownerDocument.activeElement?.matches('button')) firstField(panel)?.focus({ preventScroll: true })
    onSubmit()
  }
  return <form ref={element => { panelRef.current = element }} className="ssis-references-panel" role="group" aria-label={label} noValidate autoComplete="off"
    onSubmit={submit} onKeyDown={closeOnEscape(onClose)}>
    <h3>{title}</h3>
    {children}
    <div className="ssis-references-actions">
      <button type="button" disabled={cancelDisabled} onClick={onClose}>Cancel</button>
      <button type="submit" className="primary" disabled={submitDisabled}>{submitLabel}</button>
    </div>
  </form>
}

/** A question before something a catalog cannot give back. The safe answer has focus, so a stray Enter changes nothing. */
export function CatalogQuestion({ documentId, label, opened, onClose, onSubmit, submitLabel, submitDisabled, children }: PanelProps) {
  const textId = useId(), cancelRef = useRef<HTMLButtonElement>(null)
  const panelRef = usePanelFocus(documentId, opened, () => cancelRef.current)
  return <div ref={element => { panelRef.current = element }} className="ssis-confirm ssis-references-remove" role="alertdialog" aria-label={label} aria-describedby={textId}
    onKeyDown={closeOnEscape(onClose)}>
    <div id={textId}>{children}</div>
    <button type="button" ref={cancelRef} onClick={onClose}>Cancel</button>
    <button type="button" className="danger" disabled={submitDisabled} onClick={() => { cancelRef.current?.focus({ preventScroll: true }); onSubmit() }}>{submitLabel}</button>
  </div>
}
