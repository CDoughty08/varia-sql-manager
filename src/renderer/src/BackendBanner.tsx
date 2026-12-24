import { useEffect, useState } from 'react'
import type { BackendState } from '../../shared/contracts'
import type { BackendNotice } from './services/backend'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { useCommandEnabled } from './core/useCommand'
import Icon from './Icon'
import StateChipPopover from './kit/StateChipPopover'

const count = (n: number, noun: string, plural = noun + 's') => `${n} ${n === 1 ? noun : plural}`
const were = (n: number) => n === 1 ? 'was' : 'were'

/** The status bar's backend segment: Ready (the runtime is in its tooltip), or what the backend is doing. */
export function backendStatusText(state: BackendState): string {
  switch (state.status) {
    case 'starting': return 'Starting SQL backend…'
    case 'ready': return 'Ready'
    case 'unresponsive': return 'SQL backend not responding…'
    case 'restarting': return 'Restarting SQL backend…'
    default: return 'SQL backend unavailable'
  }
}

/** The sentence for losses the user has not dismissed yet. Nothing is ever re-run, and the banner says so. A running query is
 *  a script or a BigQuery result loading into memory. */
export function noticeText(notice: BackendNotice): string {
  if (!notice.unexpected) return `The SQL backend was restarted. ${count(notice.connections, 'connection')} ${were(notice.connections)} closed.`
  return `The SQL backend stopped unexpectedly and was restarted. ${count(notice.connections, 'connection')} ${were(notice.connections)} lost and ${count(notice.queries, 'running query', 'running queries')} ${were(notice.queries)} stopped; nothing was re-run.`
}

function alertKeyFor(state: BackendState, notice: BackendNotice | undefined): string {
  if (state.status === 'unresponsive') return 'unresponsive'
  if (state.status === 'failed') return `failed:${state.message}:${state.details}`
  if (notice) return `notice:${notice.unexpected ? 1 : 0}:${notice.connections}:${notice.queries}:${notice.details ?? ''}`
  return ''
}

/** The backend's Ready as a dot alone, before the connection's facts, which say the rest (QueryStatusBar's `compact`). */
export function BackendReadyDot({ idle = false, tooltip }: Pick<BackendBannerProps, 'idle' | 'tooltip'>) {
  return <span className="backend-status compact" title={tooltip}><span className={idle ? 'status-dot' : 'status-dot online'} /><span className="visually-hidden">Ready</span></span>
}

export interface BackendBannerProps {
  /** A ready backend is only its dot, with the word and the runtime in the tooltip: the active query's state stands beside it. */
  readonly compact?: boolean
  /** That query is not connected: a ready backend's dot is neutral, not green. */
  readonly idle?: boolean
  readonly tooltip?: string
}

/**
 * The persistent status-bar backend segment (fixed slot[1]): renders a plain inert `<span>` whenever healthy, and
 * promotes to an interactive `StateChipPopover` with an auto-opened pinned floating popover when the backend is
 * unresponsive, failed, or restarted with a notice.
 */
export default function BackendBanner({ compact = false, idle = false, tooltip }: BackendBannerProps) {
  const { backend, commands } = useWorkbench()
  const { state, notice } = useServiceSnapshot(backend)
  const canReconnect = useCommandEnabled('connection.reconnect')
  const canReconnectAll = useCommandEnabled('connection.reconnectAll')
  // Which details were copied, so a later failure offers its own copy again.
  const [copied, setCopied] = useState<string>()
  const alertKey = alertKeyFor(state, notice)
  const [open, setOpen] = useState(() => !!alertKey)

  useEffect(() => {
    setOpen(!!alertKey)
  }, [alertKey])

  const restart = () => { void commands.execute('backend.restart', undefined, 'toolbar') }

  if (!alertKey) {
    if (compact && state.status === 'ready') return <BackendReadyDot idle={idle} tooltip={tooltip} />
    return <span className="backend-status" title={tooltip}><span className={`status-dot ${state.status === 'ready' ? 'online' : ''}`} />{backendStatusText(state)}</span>
  }

  const tone = state.status === 'unresponsive' ? 'warning' : 'error'
  const isReadyWithNotice = state.status === 'ready' && !!notice
  const triggerContent = isReadyWithNotice
    ? <><span className="status-dot online" aria-hidden="true" /><Icon name="warning" className="backend-status-notice-icon" />Ready</>
    : <><span className="status-dot" aria-hidden="true" />{backendStatusText(state)}</>

  let popoverBody: React.ReactNode
  let popoverRole: 'alert' | 'status' = 'alert'

  if (state.status === 'unresponsive') {
    popoverRole = 'status'
    popoverBody = <>
      <span className="backend-banner-text">The SQL backend is not responding. You can keep waiting, or restart it; restarting closes all connections and rolls back uncommitted transactions.</span>
      <div className="backend-banner-actions"><button type="button" onClick={restart}>Restart now</button></div>
    </>
  } else if (state.status === 'failed') {
    const details = state.details
    // Through main, like every copy: the page never touches the clipboard itself.
    const copy = () => { void window.varia.writeClipboardText(details).then(result => setCopied(result.ok ? details : undefined), () => setCopied(undefined)) }
    popoverBody = <>
      <span className="backend-banner-text">{state.message}</span>
      <div className="backend-banner-actions">
        <button type="button" onClick={restart}>Restart SQL Backend</button>
        <button type="button" onClick={copy}>{copied === details ? 'Copied' : 'Copy details'}</button>
      </div>
    </>
  } else {
    const activeNotice = notice!
    const details = activeNotice.unexpected ? activeNotice.details : undefined
    const copy = details ? () => { void window.varia.writeClipboardText(details).then(result => setCopied(result.ok ? details : undefined), () => setCopied(undefined)) } : undefined
    popoverBody = <>
      <span className="backend-banner-text">{noticeText(activeNotice)}</span>
      <div className="backend-banner-actions">
        {canReconnectAll && <button type="button" onClick={() => { void commands.execute('connection.reconnectAll', undefined, 'toolbar') }}>Reconnect All</button>}
        {canReconnect && <button type="button" onClick={() => { void commands.execute('connection.reconnect', undefined, 'toolbar') }}>Reconnect…</button>}
        {copy && <button type="button" onClick={copy}>{copied === details ? 'Copied' : 'Copy details'}</button>}
        <button type="button" onClick={() => backend.dismiss()}>Dismiss</button>
      </div>
    </>
  }

  return <StateChipPopover
    open={open}
    onOpenChange={setOpen}
    tone={tone}
    placement="above"
    align="start"
    dismissOnOutsideClick={false}
    dismissOnModal={false}
    triggerClassName="backend-status"
    triggerTitle={state.status === 'ready' ? tooltip : undefined}
    triggerDataAttributes={{ 'data-has-notice': notice ? 'true' : undefined }}
    triggerContent={triggerContent}
    popoverClassName={tone === 'warning' ? 'backend-banner warning' : 'backend-banner'}
    popoverRole={popoverRole}
  >
    {popoverBody}
  </StateChipPopover>
}
