import { useEffect, useState, type ReactNode } from 'react'
import type { BackendState } from '../../shared/contracts'
import { backendSeverity, type BackendNotice } from './services/backend'
import { useServiceSnapshot, useWorkbench, useWorkspaceScope } from './core/WorkbenchContext'
import { scoped, useCommandEnabled } from './core/useCommand'
import Icon from './Icon'
import { useFocusLost } from './kit/focus-lost'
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
  // Only about the ones it counts: a server from a loss dismissed earlier may still be disconnected.
  const recovered = notice.recovered ? notice.connections === 1 ? ' This connection no longer needs reconnecting.' : ' These connections no longer need reconnecting.' : ''
  const losses: string[] = []
  if (notice.connections) losses.push(`${count(notice.connections, 'connection')} ${were(notice.connections)} ${notice.unexpected ? 'lost' : 'closed'}`)
  if (notice.queries) losses.push(`${count(notice.queries, 'running query', 'running queries')} ${were(notice.queries)} stopped`)
  const summary = losses.length ? ` ${losses.join(' and ')}.` : ''
  if (!notice.unexpected) return `The SQL backend was restarted.${summary}${recovered}`
  return `The SQL backend stopped unexpectedly and was restarted.${summary} Nothing was re-run.${recovered}`
}

function alertKeyFor(state: BackendState, notice: BackendNotice | undefined): string {
  if (state.status === 'unresponsive') return 'unresponsive'
  if (state.status === 'failed') return `failed:${state.message}:${state.details}`
  if (notice) return `notice:${notice.unexpected ? 1 : 0}:${notice.connections}:${notice.queries}:${notice.details ?? ''}`
  return ''
}

/** The notice's content. The notice goes away with whatever settles it (Dismiss, a restart, the last reconnect), so the
 *  focus one of its buttons had goes to the document rather than to the page, where keys reach nothing. */
function NoticeContent({ onFocusLost, children }: { readonly onFocusLost?: () => void; readonly children: ReactNode }) {
  const content = useFocusLost<HTMLDivElement>(onFocusLost)
  return <div ref={content} className="backend-banner-content">{children}</div>
}

/** Off while its server connects, so it goes away before the notice does and gives up the focus itself. */
function ReconnectButton({ disabled, onFocusLost, onClick }: { readonly disabled?: boolean; readonly onFocusLost?: () => void; readonly onClick: () => void }) {
  const button = useFocusLost<HTMLButtonElement>(onFocusLost)
  return <button ref={button} type="button" disabled={disabled} onClick={onClick}>Reconnect…</button>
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
  /** Takes the focus a button of the notice had when the notice went away. */
  readonly onFocusLost?: () => void
}

/**
 * The persistent status-bar backend segment (fixed slot[1]): renders a plain inert `<span>` whenever healthy, and
 * promotes to an interactive `StateChipPopover` with an auto-opened pinned floating popover when the backend is
 * unresponsive, failed, or restarted with a notice. The chip takes the plain segment's place exactly (a notice's icon
 * stands where the dot was), so nothing beside it moves when a notice comes or is dismissed.
 */
export default function BackendBanner({ compact = false, idle = false, tooltip, onFocusLost }: BackendBannerProps) {
  const { backend, commands, startupReconnect } = useWorkbench(), workspace = useWorkspaceScope()
  const { state, notice } = useServiceSnapshot(backend)
  const canReconnect = useCommandEnabled('connection.reconnect')
  const canReconnectAll = useCommandEnabled('connection.reconnectAll')
  const restartingWithNotice = (state.status === 'starting' || state.status === 'restarting') && !!notice
  const showReconnectAll = canReconnectAll || (restartingWithNotice && (startupReconnect ? startupReconnect.canReconnectAll() : commands.isEnabled('connection.reconnectAll', scoped({ state: { backendReady: true } }, workspace))))
  const showReconnect = canReconnect || (restartingWithNotice && commands.isEnabled('connection.reconnect', scoped({ state: { backendReady: true } }, workspace)))
  // Which details were copied, so a later failure offers its own copy again.
  const [copied, setCopied] = useState<string>()
  const alertKey = alertKeyFor(state, notice)
  const [open, setOpen] = useState(() => !!alertKey)

  // Once nothing is lost the notice gets out of the way. Its chip keeps the report until it is dismissed.
  const recovered = !!notice?.recovered && state.status === 'ready'

  useEffect(() => {
    setOpen(!!alertKey && !recovered)
  }, [alertKey, recovered])

  const restart = () => { void commands.execute('backend.restart', undefined, 'toolbar') }

  const severity = backendSeverity(state)
  const dot = `status-dot ${state.status === 'ready' ? 'online' : severity ?? ''}`
  if (!alertKey) {
    if (compact && state.status === 'ready') return <BackendReadyDot idle={idle} tooltip={tooltip} />
    return <span className="backend-status" title={tooltip}><span className={dot} />{backendStatusText(state)}</span>
  }

  const tone = severity ?? 'warning'
  const isReadyWithNotice = state.status === 'ready' && !!notice
  const triggerContent = isReadyWithNotice
    ? <><Icon name="warning" className="backend-status-notice-icon" />{compact ? <span className="visually-hidden">Ready</span> : 'Ready'}</>
    : <><span className={dot} aria-hidden="true" />{backendStatusText(state)}</>

  let popoverBody: ReactNode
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
        {showReconnectAll && <button type="button" disabled={!canReconnectAll} onClick={() => {
          void commands.execute('connection.reconnectAll', undefined, 'toolbar')
          // The button leaves as soon as the pass starts, while the notice stays until it is through.
          onFocusLost?.()
        }}>Reconnect All</button>}
        {showReconnect && <ReconnectButton disabled={!canReconnect} onFocusLost={onFocusLost} onClick={() => { void commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar') }} />}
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
    triggerClassName={['backend-status', isReadyWithNotice && 'notice', compact && 'compact'].filter(Boolean).join(' ')}
    triggerTitle={state.status === 'ready' ? tooltip : undefined}
    triggerDataAttributes={{ 'data-has-notice': notice ? 'true' : undefined }}
    triggerContent={triggerContent}
    popoverClassName={tone === 'warning' ? 'backend-banner warning' : 'backend-banner'}
    popoverRole={popoverRole}
  >
    <NoticeContent key={state.status === 'unresponsive' || state.status === 'failed' ? state.status : 'notice'} onFocusLost={onFocusLost}>{popoverBody}</NoticeContent>
  </StateChipPopover>
}
