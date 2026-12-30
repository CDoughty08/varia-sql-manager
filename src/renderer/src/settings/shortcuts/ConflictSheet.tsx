import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { commandDescriptor } from '../../../../shared/commands/catalog'
import type { ShortcutVerdict } from '../../../../shared/commands/conflicts'
import type { KeybindingLabel } from '../../../../shared/commands/keybindings'
import { shortcutScope, type ScopeId } from '../../../../shared/commands/scopes'
import { trapFocus } from '../../trap-focus'
import { KeyCaps } from './CaptureField'
import { windows } from '../../core/windows'
import { focusNowhere, isElement, returnFocusTo } from '../../core/focus'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import { closesDialogWindow, useDialogWindow } from '../../popouts/DialogWindow'
import { ruleScopeTitle } from './shortcut-draft'

/** The id of the "Press shortcut keys" box, which Enter on a table row focuses. */
export const captureFieldId = 'shortcuts-capture'

interface SheetProps {
  readonly title: string
  /** `alertdialog` for a question about something that just happened; `dialog` for a form. */
  readonly role?: 'alertdialog' | 'dialog'
  readonly onCancel: () => void
  readonly children: ReactNode
  readonly className?: string
  /** The id of the control that takes the focus when what the sheet did disables the one that opened it. */
  readonly fallback?: string
}
/**
 * A sheet over the Shortcuts page, inside Options: Tab stays in it, and Escape cancels it without closing Options. Its
 * first button takes focus.
 */
export function Sheet({ title, role = 'alertdialog', onCancel, children, className, fallback }: SheetProps) {
  const id = useId()
  const platform = useOptionalWorkbench()?.platform ?? 'win32'
  const { ownerDocument } = useDialogWindow()
  const markerRef = useRef<HTMLSpanElement | null>(null)
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)
  // The element that opened the sheet (read while rendering, before the sheet's autoFocus moves focus) takes focus back
  // when the sheet closes, so Options' focus trap and Escape keep working.
  // Options may be in a dialog window of its own: the document is the one the user is in.
  const [opener] = useState(() => { const doc = windows.activeDocument() ?? document; return isElement(doc.activeElement) && doc.activeElement !== doc.body ? doc.activeElement : undefined })
  useLayoutEffect(() => {
    const targetDoc = markerRef.current?.ownerDocument ?? opener?.ownerDocument ?? ownerDocument
    setPortalTarget(targetDoc.body ?? null)
  }, [opener, ownerDocument])
  useEffect(() => () => {
    // Only when focus was lost with the sheet: an action that focused something else keeps it, and StrictMode's
    // replayed cleanup (focus still in the sheet) does nothing.
    const doc = opener?.ownerDocument ?? windows.activeDocument() ?? document, active = doc.activeElement
    if (!focusNowhere(active, opener ?? doc.body)) return
    const usable = [opener, fallback ? doc.getElementById(fallback) : undefined].find(item => item?.isConnected && !item.matches(':disabled'))
    // Options stays inert under the sheet until the sheet has left the page.
    returnFocusTo(usable ?? doc.querySelector<HTMLElement>('.shortcuts-table [data-row][tabindex="0"]'), undefined, { raise: false })
  }, [opener, fallback])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') { trapFocus(event); event.stopPropagation() }
    else if (event.key === 'Escape' || closesDialogWindow(event, platform)) { event.preventDefault(); event.stopPropagation(); onCancel() }
    // Enter presses the focused button; it never reaches Options' OK, and on a radio, checkbox or list it does not
    // submit the Options form either.
    else if (event.key === 'Enter') { event.stopPropagation(); if (!(isElement(event.target) && event.target.tagName === 'BUTTON')) event.preventDefault() }
  }
  const blockScrim = (event: { target: EventTarget | null; currentTarget: EventTarget | null; preventDefault(): void; stopPropagation(): void }) => {
    if (event.target === event.currentTarget) { event.preventDefault(); event.stopPropagation() }
  }
  const sheet = <div className="shortcuts-scrim modal-portal" onPointerDown={blockScrim} onMouseDown={blockScrim}>
    <div className={'shortcuts-sheet' + (className ? ' ' + className : '')} role={role} aria-modal="true" aria-labelledby={id} tabIndex={-1} onKeyDown={keyDown}>
      <h4 id={id}>{title}</h4>
      {children}
    </div>
  </div>
  return <>
    <span ref={markerRef} hidden />
    {portalTarget && createPortal(sheet, portalTarget)}
  </>
}

interface Props {
  readonly label: KeybindingLabel
  /** The title of the command being assigned. */
  readonly commandTitle: string
  readonly scope: ScopeId
  readonly verdict: ShortcutVerdict
  readonly onReassign: () => void
  readonly onNarrower: (scope: ScopeId) => void
  readonly onCancel: () => void
}

/**
 * Assign found the key in use where the new shortcut would apply. A key does one thing in a scope, so the choices are
 * to take it from the other command (staged as a removal, undone by Reset), to use a narrower scope where the new one
 * wins, or to cancel. There is no "keep both": effective rules never overlap.
 */
export default function ConflictSheet({ label, commandTitle: title, scope, verdict, onReassign, onNarrower, onCancel }: Props) {
  const others = [...new Set(verdict.conflicts.map(rule => `${commandDescriptor(rule.command).title} (${ruleScopeTitle(rule)})`))]
  const narrower = verdict.narrowerScopes[0]
  return <Sheet title={`${label.text} is already used`} onCancel={onCancel} fallback={captureFieldId}>
    <p>{others.join(', ')} {others.length > 1 ? 'use' : 'uses'} <KeyCaps label={label} /> where {title} would ({shortcutScope(scope).title}). In a scope a key does one thing.</p>
    <ul className="shortcuts-sheet-options">
      <li><strong>Reassign</strong>: {title} gets {label.text}; {others.length > 1 ? 'they lose it' : `${commandDescriptor(verdict.conflicts[0].command).title} loses it`} (undone by Reset).</li>
      {narrower && <li><strong>Use {shortcutScope(narrower).title}</strong>: {title} gets {label.text} only there, where it wins; elsewhere the key keeps its command.</li>}
    </ul>
    <div className="shortcuts-sheet-actions">
      <button type="button" className="ui-button primary" autoFocus onClick={onReassign}>Reassign</button>
      {narrower && <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => onNarrower(narrower)}>Use {shortcutScope(narrower).title}</button>}
      <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>Cancel</button>
    </div>
  </Sheet>
}
