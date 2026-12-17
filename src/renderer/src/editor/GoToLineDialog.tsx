import { useEffect, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useWorkbench } from '../core/WorkbenchContext'
import { focusWindowOf, isElement, returnFocusTo } from '../core/focus'
import { afterModalUninerts } from '../core/modal-guard'
import { windows } from '../core/windows'
import DialogFooter from '../kit/DialogFooter'
import { DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'
import { promptHolds } from './actions'
import { maxLineDigits, parseLineNumber, type GoToLineRequest } from './go-to-line'

/**
 * SSMS's Go To Line (Ctrl+G): a line number from 1 to the query's line count, starting at the caret's line. OK moves the
 * caret to the start of that line in the query it was opened for, if that query is still the active one; Cancel and
 * Escape leave it. Focus returns to the editor either way. Portals into the active workbench window (Main or OS query
 * popout) so Ctrl+G in a popped-out editor opens right inside that window.
 */
export default function GoToLineDialog({ request }: { readonly request: GoToLineRequest }) {
  const { documents, editorDialogs } = useWorkbench()
  const [text, setText] = useState(String(request.line))
  const [targetDoc] = useState(() => documents.editorOf(request.tabId)?.getContainerDomNode?.()?.ownerDocument ?? windows.activeDocument() ?? document)
  // Read while rendering, before the field takes focus: the focused element in the target window's document and active model.
  const [returnFocus] = useState<HTMLElement | null>(() => {
    const active = targetDoc.activeElement
    return isElement(active) && active !== targetDoc.body ? active : null
  })
  const [expectedModel] = useState(() => documents.activeModel(request.tabId))
  const line = parseLineNumber(text, request.lineCount)

  useEffect(() => {
    const view = targetDoc.defaultView
    if (targetDoc !== document && (!targetDoc.body || !view || view.closed)) { editorDialogs.closeGoToLine(); return }
    focusWindowOf(targetDoc)
    if (!view || view === window) return
    const dismiss = () => editorDialogs.closeGoToLine()
    view.addEventListener('pagehide', dismiss)
    return () => view.removeEventListener('pagehide', dismiss)
  }, [targetDoc, editorDialogs])

  const close = () => {
    editorDialogs.closeGoToLine()
    if (returnFocus?.isConnected && returnFocus.ownerDocument === targetDoc && !targetDoc.defaultView?.closed) returnFocusTo(returnFocus)
    else afterModalUninerts(targetDoc, null, () => documents.focusActive())
  }
  const ok = () => {
    if (line === undefined) return
    editorDialogs.closeGoToLine()
    const editor = documents.boundEditor, model = editor?.getModel()
    if (!editor || !model || documents.getSnapshot().activeId !== request.tabId || expectedModel !== model) { close(); return }
    // Its query began waiting at its cost prompt while this was open: the caret stays, and the prompt takes the focus.
    if (promptHolds(editor)) return
    // The query may have lost lines while the dialog was open.
    const lineNumber = Math.min(line, model.getLineCount())
    editor.setPosition({ lineNumber, column: 1 })
    editor.revealLineInCenterIfOutsideViewport(lineNumber)
    const container = editor.getContainerDomNode?.() ?? null
    afterModalUninerts(targetDoc, container, () => {
      focusWindowOf(container)
      editor.focus()
    })
  }
  const keyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
  }
  const dialog = <div className="modal-backdrop"><form className="connection-modal go-to-line-dialog" role="dialog" aria-modal="true" aria-labelledby="go-to-line-title" noValidate tabIndex={-1}
    onSubmit={event => { event.preventDefault(); ok() }} onKeyDown={keyDown}>
    <DialogHeading id="go-to-line-title" title="Go To Line" closeLabel="Close Go To Line" onClose={close} />
    <div className="connection-scroll">
      <label htmlFor="go-to-line-input">{`Line number (1 - ${request.lineCount}):`}</label>
      <input className="ui-field" id="go-to-line-input" type="text" inputMode="numeric" autoComplete="off" spellCheck={false} maxLength={maxLineDigits} value={text} autoFocus
        onFocus={event => event.currentTarget.select()} aria-invalid={line === undefined || undefined} aria-describedby={line === undefined ? 'go-to-line-hint' : undefined}
        onChange={event => setText(event.target.value)} />
      {line === undefined && <p className="field-note" id="go-to-line-hint">{`Enter a number from 1 to ${request.lineCount}.`}</p>}
    </div>
    <DialogFooter trailing={<>
      <button className="ui-button primary" type="submit" disabled={line === undefined}>OK</button>
      <button className="ui-button" data-control-variant="secondary" type="button" onClick={close}>Cancel</button>
    </>} />
  </form></div>
  if (targetDoc !== document && (!targetDoc.body || targetDoc.defaultView?.closed)) return null
  return targetDoc !== document && targetDoc.body ? createPortal(dialog, targetDoc.body) : dialog
}
