import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { trapFocus } from '../trap-focus'
import { focusToReturn, isElement, returnFocusTo } from '../core/focus'
import DialogFooter from '../kit/DialogFooter'
import { useDialogWindow } from '../popouts/DialogWindow'

export interface SubDialogProps {
  readonly title: string
  readonly okLabel?: string
  readonly cancelLabel?: string
  readonly okDisabled?: boolean
  readonly cancelDisabled?: boolean
  /** Allow dismissing the dialog by clicking the backdrop. */
  readonly dismissOnBackdrop?: boolean
  /** Give long, scrollable details a named keyboard stop inside the focus trap. */
  readonly scrollLabel?: string
  onOk(): void
  onCancel(): void
  /** The id of the element that takes focus as it opens; otherwise its first field. */
  readonly initialFocus?: string
  /** A size of its own (`server-file-picker`), beside the default 420 px. */
  readonly className?: string
  /** A line beside OK and Cancel (the server file picker's count and hint). */
  readonly status?: ReactNode
  /** A destructive OK (Kill Process): Cancel takes focus as the dialog opens, so a stray Enter cancels, and OK is drawn as danger. */
  readonly destructive?: boolean
  /** A third choice between OK and Cancel (Don't Save in Save / Don't Save / Cancel). */
  readonly alternative?: { readonly label: string; run(): void }
  /** A question that needs an answer (BigQuery's cost prompt): announced as an alert dialog with `describedBy` read out,
   *  Cancel takes focus as it opens, and OK runs only from its own button, as for a destructive OK, without the danger style. */
  readonly alert?: boolean
  readonly describedBy?: string
  /** When false, suppresses per-instance focus capture/return (managed by an outer modal queue wrapper). */
  readonly manageReturnFocus?: boolean
  /** Invoked on mount right before initial focus is placed (after any closing modal's cleanup has restored focus). */
  readonly onBeforeInitialFocus?: () => void
  /** Drawn in place, over the surface it is rendered in (a query's editor and output, `.document-prompt-layer`), rather than
   *  over the whole window: not `aria-modal`, so the rest of the window, other editors and other windows stay usable; the
   *  caller makes what it covers inert. */
  readonly inline?: boolean
  /** Whether the dialog takes focus as it opens (default true); an inline one may open while the user works elsewhere. */
  readonly takeFocus?: boolean
  readonly children: ReactNode
}

/**
 * A modal dialog over another one (SSMS's Change Autogrowth, the table designer's Choose Name): a title, its fields, and
 * OK and Cancel. Tab stays inside it, and Escape and Enter are handled here, so only this dialog closes; focus returns
 * to where it was.
 */
export default function SubDialog({ title, okLabel = 'OK', cancelLabel = 'Cancel', okDisabled, cancelDisabled, dismissOnBackdrop, scrollLabel, onOk, onCancel, initialFocus, className, status, destructive, alternative, alert, describedBy, manageReturnFocus = true, onBeforeInitialFocus, inline, takeFocus = true, children }: SubDialogProps) {
  const { ownerDocument } = useDialogWindow()
  const titleId = useId()
  const form = useRef<HTMLFormElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  // Read while rendering, before the dialog takes focus.
  const returnFocus = useRef(manageReturnFocus ? focusToReturn() : null)
  // Capture mount-time focus config so toggling `destructive` mid-edit never yanks focus or triggers returnFocusTo.
  const initialFocusConfig = useRef({ initialFocus, destructive, alert, manageReturnFocus, takeFocus })
  const beforeInitialFocusRef = useRef(onBeforeInitialFocus)
  beforeInitialFocusRef.current = onBeforeInitialFocus
  useEffect(() => {
    const cfg = initialFocusConfig.current
    beforeInitialFocusRef.current?.()
    const doc = form.current?.ownerDocument ?? ownerDocument
    const target = !cfg.takeFocus ? null : (cfg.destructive || cfg.alert ? cancel.current : null)
      ?? (cfg.initialFocus ? doc.getElementById(cfg.initialFocus) : null)
      ?? form.current?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), button:not(:disabled)')
    target?.focus()
    if (!cfg.manageReturnFocus) return
    const previous = returnFocus.current
    return () => returnFocusTo(previous)
  }, [ownerDocument])
  // OK disabled while its work runs (Killing…) drops focus to the page: keep it in the dialog, where Tab and Escape work.
  // An inline dialog that took no focus leaves focus where the user put it.
  const holdsFocus = useRef(takeFocus)
  useEffect(() => {
    const doc = form.current?.ownerDocument ?? ownerDocument
    const active = doc.activeElement
    if (okDisabled && form.current && holdsFocus.current && (!active || active === doc.body)) form.current.focus()
  }, [okDisabled, ownerDocument])
  const keyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    // A portal's events still bubble to the dialog it opened over, which must not also act on them.
    event.stopPropagation()
    // An inline dialog is not modal: Tab moves on to the rest of the window, as from any panel.
    if (!inline) trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); if (!cancelDisabled) onCancel() }
    else if (event.key === 'Enter') {
      // A button presses itself and a drop-down list opens; a list box (Select Database Owner's) chooses, as OK does.
      // A destructive or alert OK runs only from its own button: prevent implicit form submission from inputs/checkboxes.
      if (isElement(event.target) && (event.target.tagName === 'BUTTON' || (event.target.tagName === 'SELECT' && (event.target as HTMLSelectElement).size <= 1))) return
      event.preventDefault()
      if (destructive || alert) return
      if (!okDisabled) onOk()
    }
  }
  const formClass = className ? `connection-modal sub-dialog ${className}` : 'connection-modal sub-dialog'
  const dialog = <form ref={form} className={formClass} role={alert ? 'alertdialog' : 'dialog'} aria-modal={inline ? undefined : 'true'} aria-labelledby={titleId} aria-describedby={describedBy} noValidate tabIndex={-1}
    onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (!okDisabled) onOk() }} onKeyDown={keyDown}
    onFocus={() => { holdsFocus.current = true }}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) holdsFocus.current = takeFocus }}>
    <div className="connection-heading"><h2 id={titleId}>{title}</h2></div>
    <div className="sub-dialog-body" role={scrollLabel ? 'region' : undefined} aria-label={scrollLabel} tabIndex={scrollLabel ? 0 : undefined}>{children}</div>
    <DialogFooter
      status={<span className="sub-dialog-status">{status}</span>}
      trailing={<>
        <button className={destructive ? 'danger' : 'primary'} type="submit" disabled={okDisabled}>{okLabel}</button>
        {alternative && <button type="button" onClick={alternative.run}>{alternative.label}</button>}
        <button type="button" ref={cancel} disabled={cancelDisabled} onClick={onCancel}>{cancelLabel}</button>
      </>}
    />
  </form>
  if (inline) return <div className="document-prompt-layer" onClick={event => {
    if (dismissOnBackdrop && !cancelDisabled && event.target === event.currentTarget) onCancel()
  }}>{dialog}</div>
  // In a portal of the active window's document: a form cannot hold another form, and a dialog OS window keeps its own document.
  return createPortal(<div className="modal-backdrop sub-dialog-backdrop" onClick={event => {
    if (dismissOnBackdrop && !cancelDisabled && event.target === event.currentTarget) onCancel()
  }}>{dialog}</div>, ownerDocument.body)
}
