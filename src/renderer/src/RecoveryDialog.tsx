import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import { focusToReturn, returnFocusTo } from './core/focus'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import Icon from './Icon'
import { savedAgo } from './services/recovery'
import { trapFocus } from './trap-focus'
import DialogFooter from './kit/DialogFooter'
import PathText from './kit/PathText'

/**
 * Recover Unsaved Documents: what AutoRecover kept of documents an earlier run or workbench did not save, all selected.
 * Recover Selected opens them as unsaved documents; Discard Selected deletes them after asking in place; Later (or
 * Escape) leaves them for the next start or File: Recover Unsaved Documents…, until Keep AutoRecover information for
 * passes.
 */
export default function RecoveryDialog() {
  const { recovery, documents, workspace } = useWorkbench()
  const { entries } = useServiceSnapshot(recovery)
  const [before] = useState(() => focusToReturn())
  const [unselected, setUnselected] = useState<ReadonlySet<string>>(() => new Set())
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const chosen = entries.filter(entry => !unselected.has(entry.id)).map(entry => entry.id)
  const all = chosen.length === entries.length, some = chosen.length > 0 && !all
  const restoreFocus = useCallback(() => {
    if (before?.isConnected && before !== before.ownerDocument.body && !before.closest('[data-workspace-hidden="true"]')) {
      returnFocusTo(before)
      return
    }
    if (!workspace || workspace.getSnapshot().active === 'sql') {
      requestAnimationFrame(() => documents?.focusActive?.())
    }
  }, [before, workspace, documents])
  const close = () => {
    if (busy) return
    recovery.closeDialog()
    restoreFocus()
  }
  // Nothing left to offer (all discarded): the dialog has done its work.
  useEffect(() => {
    if (entries.length) return
    recovery.closeDialog()
    restoreFocus()
  }, [entries.length, recovery, restoreFocus])
  const toggle = (id: string, checked: boolean) => {
    setConfirming(false)
    setUnselected(current => { const next = new Set(current); if (checked) next.delete(id); else next.add(id); return next })
  }
  const recover = () => {
    close()
    // Opening is a file task, which reports its own failures in the file banner.
    void recovery.recover(chosen)
  }
  const discard = async () => {
    setBusy(true)
    try { await recovery.discard(chosen); setConfirming(false); setUnselected(new Set()) } catch (failure) { setError(failure instanceof Error ? failure.message : 'The documents could not be discarded.') } finally { setBusy(false) }
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (busy) return
    if (confirming) setConfirming(false)
    else close()
  }
  const count = chosen.length === 1 ? '1 document' : `${chosen.length} documents`
  return <div className="modal-backdrop"><div className="connection-modal recovery-dialog" role="dialog" aria-modal="true" aria-labelledby="recovery-title" aria-describedby="recovery-text" tabIndex={-1} onKeyDown={keyDown}>
    <div className="connection-heading"><h2 id="recovery-title">Recover Unsaved Documents</h2><button type="button" className="icon-button" aria-label="Close Recover Unsaved Documents" disabled={busy} onClick={close}><Icon name="close" /></button></div>
    <div className="connection-scroll">
      <p className="field-note" id="recovery-text">Varia SQL Manager closed before these documents were saved. AutoRecover kept the copies below.</p>
      <table className="recovery-grid">
        <thead><tr>
          <th scope="col"><input type="checkbox" ref={box => { if (box) box.indeterminate = some }} aria-label="Select all documents" checked={all} disabled={busy} onChange={event => { setConfirming(false); setUnselected(event.target.checked ? new Set() : new Set(entries.map(entry => entry.id))) }} /></th>
          <th scope="col">Name</th><th scope="col">Original file</th><th scope="col">Server and database</th><th scope="col">Saved</th>
        </tr></thead>
        <tbody>{entries.map(entry => {
          const place = entry.server ? entry.database ? `${entry.server} / ${entry.database}` : entry.server : 'Not connected', saved = new Date(entry.savedAt)
          return <tr key={entry.id}>
            <td><input type="checkbox" aria-label={`Recover ${entry.name}`} checked={!unselected.has(entry.id)} disabled={busy} onChange={event => toggle(entry.id, event.target.checked)} /></td>
            <td className="recovery-name" title={entry.name}>{entry.name}</td>
            <td title={entry.path}>{entry.path ? <PathText path={entry.path} /> : 'Not saved to a file'}</td>
            <td title={place}>{place}</td>
            <td title={Number.isNaN(saved.getTime()) ? '' : saved.toLocaleString()}>{savedAgo(entry.savedAt)}</td>
          </tr>
        })}</tbody>
      </table>
      {error && <p className="connect-error" role="alert">{error}</p>}
    </div>
    <DialogFooter
      confirm={confirming ? { message: `Discard ${count}? This cannot be undone.`, keepLabel: 'Cancel', discardLabel: 'Discard', disabled: busy, onKeep: () => setConfirming(false), onDiscard: () => void discard() } : undefined}
      leading={<button type="button" disabled={!chosen.length || busy} onClick={() => { setError(''); setConfirming(true) }}>Discard Selected</button>}
      trailing={<>
        <button className="primary" type="button" autoFocus disabled={!chosen.length || busy} onClick={recover}>Recover Selected</button>
        <button type="button" disabled={busy} onClick={close}>Later</button>
      </>}
    />
  </div></div>
}
