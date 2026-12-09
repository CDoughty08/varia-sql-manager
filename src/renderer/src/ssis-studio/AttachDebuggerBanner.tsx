// Calm Pro Pause-at-Start attach-debugger chip + pinned floating popover (Tier 2 zero-shift feedback).
// Surfaces BOTH Varia.SsisHost (net48) PID and optional Tier B .NET Script Proxy PID
// with Copy PID, Resume Execution, and Stop actions.
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useCallback, useEffect, useRef, useState } from 'react'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'

export interface AttachDebuggerBannerProps {
  readonly runId: string
  readonly ssisHostPid: number
  readonly scriptProxyPid?: number
  readonly targetBand?: string
  readonly message?: string
  readonly busy?: boolean
  readonly onResume: (runId: string) => void
  readonly onStop: (runId: string) => void
  readonly onCopyPid?: (pid: number, kind: 'host' | 'proxy') => Promise<void> | void
}

export default function AttachDebuggerBanner({
  runId,
  ssisHostPid,
  scriptProxyPid,
  targetBand,
  message,
  busy = false,
  onResume,
  onStop,
  onCopyPid
}: AttachDebuggerBannerProps) {
  const [open, setOpen] = useState(true)
  const [copiedKind, setCopiedKind] = useState<'host' | 'proxy' | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setOpen(true)
  }, [runId])

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const copyPid = useCallback(async (pid: number, kind: 'host' | 'proxy') => {
    try {
      if (onCopyPid) {
        await onCopyPid(pid, kind)
      } else if (typeof window !== 'undefined' && window.varia?.writeClipboardText) {
        await window.varia.writeClipboardText(String(pid))
      }
      setCopiedKind(kind)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setCopiedKind(null)
      }, 2000)
    } catch {
      // Clipboard write unavailable; ignore cleanly.
    }
  }, [onCopyPid])

  return <StateChipPopover
    open={open}
    onOpenChange={setOpen}
    tone="warning"
    placement="below"
    align="end"
    dismissOnOutsideClick={false}
    dismissOnModal={false}
    triggerClassName="ui-button ssis-run-btn ssis-attach-chip"
    triggerTitle={message ?? 'Waiting for debugger — attach and click Resume'}
    triggerAriaLabel={`Paused at Start, Host PID ${ssisHostPid}. Toggle debugger attach details.`}
    triggerContent={<><Icon name="debug-pause" /><span>{`Paused · PID ${ssisHostPid}`}</span></>}
    popoverClassName="ssis-attach-banner"
    popoverRole="status"
    popoverAriaLive="polite"
    popoverAriaLabel="Paused at Start — Waiting for Debugger"
    popoverDataAttributes={{ 'data-run-id': runId }}
  >
    <div className="ssis-attach-head">
      <span className="ssis-attach-icon state-chip-popover-icon" aria-hidden="true">
        <Icon name="debug-pause" />
      </span>
      <strong className="ssis-attach-title" title={message ?? 'Waiting for debugger — attach and click Resume'}>
        Paused at Start
      </strong>
    </div>

    <div className="ssis-attach-pids">
      <span className="ssis-attach-pid-group">
        <span className="ssis-attach-pid-label">Varia.SsisHost (net48{targetBand ? ` · ${targetBand}` : ''}):</span>
        <code className="ssis-attach-pid-code" data-testid="ssis-host-pid">{ssisHostPid}</code>
        <button
          type="button"
          className="ui-button ssis-attach-copy-btn"
          data-control-variant="secondary"
          title="Copy Varia.SsisHost PID for Visual Studio, Rider, or VS Code attach"
          onClick={() => { void copyPid(ssisHostPid, 'host') }}
        >
          <Icon name={copiedKind === 'host' ? 'check' : 'copy'} />
          <span>{copiedKind === 'host' ? 'Copied Host PID' : 'Copy Host PID'}</span>
        </button>
      </span>

      {scriptProxyPid !== undefined && <span className="ssis-attach-pid-group">
        <span className="ssis-attach-pid-label">.NET Script Proxy:</span>
        <code className="ssis-attach-pid-code" data-testid="ssis-script-proxy-pid">{scriptProxyPid}</code>
        <button
          type="button"
          className="ui-button ssis-attach-copy-btn"
          data-control-variant="secondary"
          title="Copy .NET Script Proxy child PID for Rider, VS Code, or Visual Studio attach"
          onClick={() => { void copyPid(scriptProxyPid, 'proxy') }}
        >
          <Icon name={copiedKind === 'proxy' ? 'check' : 'copy'} />
          <span>{copiedKind === 'proxy' ? 'Copied Proxy PID' : 'Copy Proxy PID'}</span>
        </button>
      </span>}
    </div>

    <div className="ssis-attach-actions">
      <button
        type="button"
        className="ui-button primary ssis-attach-action-btn"
        disabled={busy}
        title="Release Pause-at-Start gate and begin executing tasks"
        onClick={() => onResume(runId)}
      >
        <Icon name="play" />
        <span>Resume</span>
      </button>
      <button
        type="button"
        className="ui-button ssis-attach-action-btn"
        data-control-variant="secondary"
        disabled={busy}
        title="Cancel paused local execution cleanly"
        onClick={() => onStop(runId)}
      >
        <Icon name="debug-stop" />
        <span>Stop</span>
      </button>
    </div>
  </StateChipPopover>
}
