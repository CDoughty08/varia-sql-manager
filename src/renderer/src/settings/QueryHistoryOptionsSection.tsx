import { useCallback, useEffect, useRef, useState } from 'react'
import type { QueryHistoryStatusInfo } from '../../../shared/query-history'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'

function formatPayload(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * Storage summary and Clear History action rendered inside Tools › Options › Environment › Query History.
 * M2: Routes clear through QueryHistoryService when available so any open Query History tab updates immediately,
 * and guards all async state updates against unmount.
 */
export function QueryHistoryOptionsSection() {
  const workbench = useOptionalWorkbench()
  const [status, setStatus] = useState<QueryHistoryStatusInfo | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState('')
  const liveRef = useRef(true)
  const ask = useRef<HTMLButtonElement>(null)
  const unavailable = busy || confirming || !status || status.entryCount === 0
  const dismiss = () => { setConfirming(false); ask.current?.focus() }

  const load = useCallback(async () => {
    try {
      const response = await window.varia?.queryHistory?.status()
      if (liveRef.current && response?.ok) setStatus(response.value)
    } catch { /* Unavailable in minimal test harnesses. */ }
  }, [])

  useEffect(() => {
    liveRef.current = true
    void load()
    return () => { liveRef.current = false }
  }, [load])

  const clear = async (keepPinned: boolean) => {
    setBusy(true)
    dismiss()
    try {
      if (workbench?.queryHistory) {
        const result = await workbench.queryHistory.clearHistory(keepPinned)
        if (!liveRef.current) return
        if (result.ok) {
          setMessage(`Cleared ${result.deleted} history ${result.deleted === 1 ? 'entry' : 'entries'}.`)
        } else {
          setMessage(result.error ?? 'Could not clear query history.')
        }
        await load()
      } else {
        const response = await window.varia?.queryHistory?.clear({ keepPinned })
        if (!liveRef.current) return
        if (response?.ok) {
          setMessage(`Cleared ${response.value.deleted} history ${response.value.deleted === 1 ? 'entry' : 'entries'}.`)
          await load()
        } else if (response) {
          setMessage(response.error)
        }
      }
    } catch {
      if (liveRef.current) setMessage('Could not clear query history.')
    } finally {
      if (liveRef.current) setBusy(false)
    }
  }

  const modeSummary = !status
    ? 'Checking local history storage…'
    : status.persistenceMode === 'memory-only'
      ? `Session only (no OS encryption) · ${status.entryCount.toLocaleString()} of ${status.maxEntries.toLocaleString()} entries (${formatPayload(status.totalPayloadBytes)})`
      : `Encrypted on disk (AES-256-GCM) · ${status.entryCount.toLocaleString()} of ${status.maxEntries.toLocaleString()} entries (${formatPayload(status.totalPayloadBytes)})`

  return <section className="options-group" aria-labelledby="query-history-storage-heading">
    <div className="options-section-head">
      <h4 className="options-category" id="query-history-storage-heading">Stored history</h4>
      <p className="options-section-description">Clear recorded SQL executions from disk or session memory immediately.</p>
    </div>
    <div className="qh-options-storage">
      <p className="options-note">{modeSummary}</p>
      <div className="qh-options-actions">
        {/* Stays in place, and focusable, while its question is open: a second click must not reach a button that deletes, and focus has a place to return to. */}
        <button
          ref={ask}
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          aria-disabled={unavailable || undefined}
          onMouseDown={event => { if (confirming) event.preventDefault() }}
          onClick={() => { if (!unavailable) { setMessage(''); setConfirming(true) } }}
        >
          Clear History…
        </button>
      </div>
      {confirming && <div className="qh-options-confirm" role="group" aria-label="Confirm Clear History"
        // Escape answers the question (no), as Cancel does, instead of closing the dialog and its unsaved changes.
        onKeyDown={event => { if (event.key !== 'Escape') return; event.preventDefault(); event.stopPropagation(); dismiss() }}>
        <Icon name="warning" /><span className="qh-options-question">Remove recorded queries from local history? This cannot be undone.</span>
        <span className="qh-options-confirm-actions">
          {(status?.pinnedCount ?? 0) > 0 && (
            <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => void clear(true)}>Clear Unpinned Only</button>
          )}
          <button type="button" className="ui-button danger" onClick={() => void clear(false)}>Confirm Clear All</button>
          <button type="button" className="ui-button" data-control-variant="secondary" autoFocus onClick={dismiss}>Cancel</button>
        </span>
      </div>}
      {message && <p className="options-note">{message}</p>}
    </div>
  </section>
}
