import { useState } from 'react'
import type { BackendNotice } from './services/backend'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { useCommandEnabled } from './core/useCommand'

const count = (n: number, noun: string, plural = noun + 's') => `${n} ${n === 1 ? noun : plural}`
const were = (n: number) => n === 1 ? 'was' : 'were'

/** The sentence for losses the user has not dismissed yet. Nothing is ever re-run, and the banner says so. A running query is
 *  a script or a BigQuery result loading into memory. */
export function noticeText(notice: BackendNotice): string {
  if (!notice.unexpected) return `The SQL backend was restarted. ${count(notice.connections, 'connection')} ${were(notice.connections)} closed.`
  return `The SQL backend stopped unexpectedly and was restarted. ${count(notice.connections, 'connection')} ${were(notice.connections)} lost and ${count(notice.queries, 'running query', 'running queries')} ${were(notice.queries)} stopped; nothing was re-run.`
}

/** The backend's problems: not responding, failed, or restarted with connections lost. */
export default function BackendBanner() {
  const { backend, commands } = useWorkbench()
  const { state, notice } = useServiceSnapshot(backend)
  const canReconnect = useCommandEnabled('connection.reconnect')
  const canReconnectAll = useCommandEnabled('connection.reconnectAll')
  // Which details were copied, so a later failure offers its own copy again.
  const [copied, setCopied] = useState<string>()
  const restart = () => { void commands.execute('backend.restart', undefined, 'toolbar') }
  if (state.status === 'unresponsive') {
    return <div className="global-error warning backend-banner" role="status">
      <span className="backend-banner-text">The SQL backend is not responding. You can keep waiting, or restart it; restarting closes all connections and rolls back uncommitted transactions.</span>
      <div className="backend-banner-actions"><button onClick={restart}>Restart now</button></div>
    </div>
  }
  if (state.status === 'failed') {
    const details = state.details
    // Through main, like every copy: the page never touches the clipboard itself.
    const copy = () => { void window.varia.writeClipboardText(details).then(result => setCopied(result.ok ? details : undefined), () => setCopied(undefined)) }
    return <div className="global-error backend-banner" role="alert">
      <span className="backend-banner-text">{state.message}</span>
      <div className="backend-banner-actions"><button onClick={restart}>Restart SQL Backend</button><button onClick={copy}>{copied === details ? 'Copied' : 'Copy details'}</button></div>
    </div>
  }
  if (!notice) return null
  const details = notice.unexpected ? notice.details : undefined
  const copy = details ? () => { void window.varia.writeClipboardText(details).then(result => setCopied(result.ok ? details : undefined), () => setCopied(undefined)) } : undefined
  return <div className="global-error backend-banner" role="alert">
    <span className="backend-banner-text">{noticeText(notice)}</span>
    <div className="backend-banner-actions">
      {canReconnectAll && <button onClick={() => { void commands.execute('connection.reconnectAll', undefined, 'toolbar') }}>Reconnect All</button>}
      {canReconnect && <button onClick={() => { void commands.execute('connection.reconnect', undefined, 'toolbar') }}>Reconnect…</button>}
      {copy && <button onClick={copy}>{copied === details ? 'Copied' : 'Copy details'}</button>}
      <button onClick={() => backend.dismiss()}>Dismiss</button>
    </div>
  </div>
}
