import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { focusToReturn, focusWindowOf, returnFocusTo } from './core/focus'
import { useWorkbench } from './core/WorkbenchContext'
import { windows } from './core/windows'
import DialogFooter from './kit/DialogFooter'
import PathText from './kit/PathText'
import { DialogHeading } from './popouts/DialogWindow'
import type { UnsavedDocument } from './services/unsaved-review'
import { trapFocus } from './trap-focus'

/**
 * SSMS's one question for a command that closes several unsaved documents (Close All, Close All But This, Close to the
 * Right): all are checked, Save Selected saves those and closes the rest without saving, and Cancel closes nothing. It
 * opens in the window the command came from.
 */
export default function UnsavedDocumentsDialog({ documents }: { readonly documents: readonly UnsavedDocument[] }) {
  const { unsavedReview } = useWorkbench()
  const [page] = useState(() => windows.activeDocument() ?? document)
  // Read while rendering, before the dialog takes the focus.
  const [before] = useState(() => focusToReturn())
  const [unselected, setUnselected] = useState<ReadonlySet<string>>(() => new Set())
  const chosen = documents.filter(item => !unselected.has(item.id))
  const mountedRef = useRef(false)
  const documentsRef = useRef(documents)
  documentsRef.current = documents

  useEffect(() => {
    mountedRef.current = true
    // Defer via microtask so React StrictMode's synchronous effect replay does not cancel an active prompt.
    return () => {
      mountedRef.current = false
      queueMicrotask(() => {
        if (!mountedRef.current && unsavedReview.getSnapshot() === documentsRef.current) unsavedReview.answer(undefined)
      })
    }
  }, [unsavedReview])

  useEffect(() => {
    focusWindowOf(page)
    const view = page.defaultView
    if (!view || view === window) return
    const cancel = () => unsavedReview.answer(undefined)
    view.addEventListener('pagehide', cancel)
    return () => view.removeEventListener('pagehide', cancel)
  }, [page, unsavedReview])

  // The documents that close pass the focus on themselves.
  const answer = (save?: ReadonlySet<string>) => {
    unsavedReview.answer(save)
    returnFocusTo(before)
  }
  const toggle = (id: string, checked: boolean) => setUnselected(current => {
    const next = new Set(current)
    if (checked) next.delete(id)
    else next.add(id)
    return next
  })
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); answer() }
  }
  return createPortal(<div className="modal-backdrop"><div className="connection-modal recovery-dialog unsaved-dialog" role="dialog" aria-modal="true" aria-labelledby="unsaved-title" aria-describedby="unsaved-text" tabIndex={-1} onKeyDown={keyDown}>
    <DialogHeading id="unsaved-title" title="Save Changes" closeLabel="Close Save Changes" onClose={() => answer()} />
    <div className="connection-scroll">
      <p className="field-note" id="unsaved-text">{documents.length} documents have unsaved changes. Selected ones are saved before they close; the others close without saving.</p>
      <table className="recovery-grid">
        <thead><tr>
          <th scope="col"><input type="checkbox" aria-label="Select all documents" ref={box => { if (box) box.indeterminate = chosen.length > 0 && chosen.length < documents.length }} checked={chosen.length === documents.length} onChange={event => setUnselected(event.target.checked ? new Set() : new Set(documents.map(item => item.id)))} /></th>
          <th scope="col">Name</th><th scope="col">File</th>
        </tr></thead>
        <tbody>{documents.map(item => <tr key={item.id}>
          <td><input type="checkbox" aria-label={`Save ${item.name}`} checked={!unselected.has(item.id)} onChange={event => toggle(item.id, event.target.checked)} /></td>
          <td className="recovery-name" title={item.name}>{item.name}</td>
          <td title={item.place}><PathText path={item.place} /></td>
        </tr>)}</tbody>
      </table>
    </div>
    <DialogFooter trailing={<>
      <button className="primary" type="button" autoFocus disabled={!chosen.length} onClick={() => answer(new Set(chosen.map(item => item.id)))}>Save Selected</button>
      <button type="button" onClick={() => answer(new Set())}>Don't Save Any</button>
      <button type="button" onClick={() => answer()}>Cancel</button>
    </>} />
  </div></div>, page.body)
}
