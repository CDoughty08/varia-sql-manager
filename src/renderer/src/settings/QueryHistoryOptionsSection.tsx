import { useCallback, useEffect, useRef, useState } from 'react'
import type { QueryHistoryStatusInfo } from '../../../shared/query-history'
import { useOptionalWorkbench } from '../core/WorkbenchContext'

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
    setConfirming(false)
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
        {!confirming ? (
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy || !status || status.entryCount === 0}
            onClick={() => { setMessage(''); setConfirming(true) }}
          >
            Clear History…
          </button>
        ) : (
          <>
            <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
            {(status?.pinnedCount ?? 0) > 0 && (
              <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void clear(true)}>Clear Unpinned Only</button>
            )}
            <button type="button" className="ui-button" data-control-variant="primary" disabled={busy} onClick={() => void clear(false)}>Confirm Clear All</button>
          </>
        )}
      </div>
      {message && <p className="options-note">{message}</p>}
    </div>
  </section>
}
