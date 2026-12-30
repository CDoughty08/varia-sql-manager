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
   *  Cancel takes focus as it opens, and OK runs only from its own button, as for a destructive OK, without the danger style.
   *  An inline one is a plain dialog: it may open without focus, and its caller announces it (an alert role would too). */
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
  /** What its name starts with for assistive technology, not shown: whose dialog it is, where several can show at once. */
  readonly labelPrefix?: string
  readonly children: ReactNode
}

/**
 * A modal dialog over another one (SSMS's Change Autogrowth, the table designer's Choose Name): a title, its fields, and
 * OK and Cancel. Tab stays inside it, and Escape and Enter are handled here, so only this dialog closes; focus returns
 * to where it was.
 */
export default function SubDialog({ title, okLabel = 'OK', cancelLabel = 'Cancel', okDisabled, cancelDisabled, dismissOnBackdrop, scrollLabel, onOk, onCancel, initialFocus, className, status, destructive, alternative, alert, describedBy, manageReturnFocus = true, onBeforeInitialFocus, inline, takeFocus = true, labelPrefix, children }: SubDialogProps) {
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
      // Held since the press that opened the dialog: that press never answers it.
      if (event.repeat) { event.preventDefault(); return }
      // A button presses itself and a drop-down list opens; a ListBox (Select Database Owner's) chooses, as OK does.
      // A destructive or alert OK runs only from its own button: prevent implicit form submission from inputs/checkboxes.
      if (isElement(event.target) && (event.target.tagName === 'BUTTON' || event.target.tagName === 'SELECT' || event.target.tagName === 'TEXTAREA' || event.target.tagName === 'A' || !!event.target.closest('a[href]'))) return
      event.preventDefault()
      if (destructive || alert) return
      if (!okDisabled) onOk()
    }
  }
  const formClass = className ? `connection-modal sub-dialog ${className}` : 'connection-modal sub-dialog'
  const dialog = <form ref={form} className={formClass} role={alert && !inline ? 'alertdialog' : 'dialog'} aria-modal={inline ? undefined : 'true'} aria-labelledby={titleId} aria-describedby={describedBy} noValidate tabIndex={-1}
    onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (!okDisabled) onOk() }} onKeyDown={keyDown}
    onFocus={() => { holdsFocus.current = true }}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) holdsFocus.current = takeFocus }}>
    <div className="connection-heading"><h2 id={titleId}>{labelPrefix && <span className="visually-hidden">{labelPrefix}: </span>}{title}</h2></div>
    <div className="sub-dialog-body" role={scrollLabel ? 'region' : undefined} aria-label={scrollLabel} tabIndex={scrollLabel ? 0 : undefined}>{children}</div>
    <DialogFooter wrap={inline}
      status={<span className="sub-dialog-status" title={typeof status === 'string' ? status : undefined}>{status}</span>}
      trailing={<>
        <button className={destructive ? 'danger' : 'primary'} type="submit" disabled={okDisabled}>{okLabel}</button>
        {alternative && <button type="button" onClick={alternative.run}>{alternative.label}</button>}
        <button type="button" ref={cancel} disabled={cancelDisabled} onClick={onCancel}>{cancelLabel}</button>
      </>}
    />
  </form>
  // A press on its backdrop (the query behind it) goes to the dialog, as a press on the query would go to the query: focus
  // stays in it, or moves to it (and so to its query's group) from elsewhere. Not a modal guard's to keep.
  const holdFocus = (event: { target: unknown; currentTarget: HTMLElement; nativeEvent: { offsetX: number; offsetY: number }; preventDefault(): void }) => {
    if (event.target !== event.currentTarget) return
    // A press on its own scrollbar (a query shorter than the prompt) scrolls it.
    const { offsetX, offsetY } = event.nativeEvent
    if (offsetX >= event.currentTarget.clientWidth && event.currentTarget.clientWidth > 0 || offsetY >= event.currentTarget.clientHeight && event.currentTarget.clientHeight > 0) return
    event.preventDefault()
    if (form.current?.contains(form.current.ownerDocument.activeElement)) return
    if (cancel.current && !cancel.current.disabled) cancel.current.focus({ preventScroll: true })
    else form.current?.focus({ preventScroll: true })
  }
  if (inline) return <div className="document-prompt-layer" onPointerDown={holdFocus} onMouseDown={holdFocus} onClick={event => {
    if (dismissOnBackdrop && !cancelDisabled && event.target === event.currentTarget) onCancel()
  }}>{dialog}</div>
  // In a portal of the active window's document: a form cannot hold another form, and a dialog OS window keeps its own document.
  return createPortal(<div className="modal-backdrop sub-dialog-backdrop" onClick={event => {
    if (dismissOnBackdrop && !cancelDisabled && event.target === event.currentTarget) onCancel()
  }}>{dialog}</div>, ownerDocument.body)
}
