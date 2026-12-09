import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type {
  SsisWinFormsActiveSession,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult
} from '../../../shared/ssis-studio/winforms'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

export interface WinFormsOverlayProps {
  readonly session: SsisWinFormsActiveSession
  readonly onBringToFront: () => Promise<SsisWinFormsBringToFrontResult>
  readonly onForceClose: () => Promise<SsisWinFormsForceCloseResult>
}

function formatSqlBand(band: SsisWinFormsActiveSession['targetBand']): string {
  if (band === '15.0') return 'SQL Server 2019 (15.0)'
  if (band === '17.0') return 'SQL Server 2025 (17.0)'
  return 'SQL Server 2022 (16.0)'
}

function statusPillFor(state: SsisWinFormsActiveSession['state']): {
  readonly tone: 'info' | 'warn' | 'ok'
  readonly icon: 'loading' | 'window'
  readonly spin: boolean
  readonly label: string
} {
  if (state === 'opening') return { tone: 'info', icon: 'loading', spin: true, label: 'Starting Host' }
  if (state === 'saving') return { tone: 'ok', icon: 'loading', spin: true, label: 'Applying XML' }
  if (state === 'closing') return { tone: 'warn', icon: 'loading', spin: true, label: 'Closing Host' }
  return { tone: 'info', icon: 'window', spin: false, label: 'Dialog Active' }
}

/**
 * Calm Pro interactive in-page modal overlay displayed inside SSIS Studio while a native Windows WinForms
 * IDtsTaskUI / IDtsComponentUI dialog is active in Varia.SsisHost.
 *
 * Blocks concurrent SSIS Studio mutations while staying 100% interactive (Electron mainWindow is NEVER
 * disabled via setEnabled(false)), offering Bring Dialog to Front and Force-Close WinForms Host recovery.
 */
export default function WinFormsOverlay({
  session,
  onBringToFront,
  onForceClose
}: WinFormsOverlayProps) {
  const [bringing, setBringing] = useState(false)
  const [forcing, setForcing] = useState(false)
  const [feedback, setFeedback] = useState<{ readonly tone: 'info' | 'warn'; readonly text: string } | null>(null)
  const bringBtnRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    bringBtnRef.current?.focus()
    return () => { aliveRef.current = false }
  }, [session.sessionId])

  const busy = forcing || session.state === 'closing' || session.state === 'saving'

  const handleBringToFront = async () => {
    if (bringing || busy) return
    setBringing(true)
    setFeedback(null)
    try {
      const res = await onBringToFront()
      if (!aliveRef.current) return
      if (res.focused) {
        setFeedback({ tone: 'info', text: 'Brought the native Windows SSIS dialog to the foreground.' })
      } else if (res.active && !res.hasWindow) {
        setFeedback({ tone: 'warn', text: 'The native dialog window is still initializing. Try again in a moment, or force-close the host if it is stuck.' })
      } else {
        setFeedback({ tone: 'warn', text: 'Could not focus the native Windows dialog. Use Force-Close WinForms Host to recover.' })
      }
    } catch (error) {
      if (!aliveRef.current) return
      setFeedback({ tone: 'warn', text: error instanceof Error ? error.message : 'Could not reach Varia.SsisHost.' })
    } finally {
      if (aliveRef.current) setBringing(false)
    }
  }

  const handleForceClose = async () => {
    if (busy) return
    setForcing(true)
    setFeedback({ tone: 'warn', text: 'Terminating Varia.SsisHost and resetting the overlay…' })
    try {
      await onForceClose()
    } catch (error) {
      if (!aliveRef.current) return
      setFeedback({ tone: 'warn', text: error instanceof Error ? error.message : 'Could not force-close WinForms host.' })
      setForcing(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
  }

  const pill = statusPillFor(session.state)

  return <div
    className="ssis-winforms-backdrop"
    data-ssis-winforms-overlay="true"
    onPointerDown={event => { event.stopPropagation() }}
    onMouseDown={event => { event.stopPropagation() }}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation() }}
  >
    <div
      className="connection-modal ssis-modal ssis-winforms-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-winforms-title"
      aria-describedby="ssis-winforms-desc"
      onKeyDown={onKeyDown}
    >
      <div className="connection-heading">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true">
            <Icon name="ssis-host" />
          </span>
          <h2 id="ssis-winforms-title">Native Windows SSIS Editor Active</h2>
        </div>
        <span className={`ssis-pill ${pill.tone}`}>
          <Icon name={pill.icon} spin={pill.spin} />
          <span>{pill.label}</span>
        </span>
      </div>

      <div className="connection-scroll ssis-modal-body">
        <div className="ssis-winforms-target-card">
          <div className="ssis-winforms-target-head">
            <span className="ssis-winforms-target-icon" aria-hidden="true">
              <Icon name={session.targetKind === 'component' ? 'ssis-dataflow' : 'ssis-controlflow'} />
            </span>
            <div className="ssis-winforms-target-copy">
              <strong className="ssis-winforms-target-name">{session.targetName}</strong>
              <div className="ssis-winforms-target-meta">
                <span>Package: {session.packageName}</span>
                <span>Host: Varia.SsisHost (net48 x64)</span>
              </div>
            </div>
          </div>
          <div className="ssis-winforms-pills">
            <span className="ssis-pill neutral">{session.targetTypeLabel}</span>
            <span className="ssis-pill info">{session.targetKind === 'component' ? 'Data Flow Component (IDtsComponentUI)' : 'Control Flow Task (IDtsTaskUI)'}</span>
            <span className="ssis-pill accent">{formatSqlBand(session.targetBand)}</span>
          </div>
        </div>

        <p className="field-note" id="ssis-winforms-desc">
          {session.state === 'opening'
            ? 'Starting the native Windows SSIS editor window… Editing inside SSIS Studio is paused until the dialog closes.'
            : 'The native Windows SSIS editor is open in a separate dialog window. Editing inside SSIS Studio is paused while the WinForms dialog is open so package XML stays consistent.'}
        </p>

        <p className="field-note">
          Click <strong>OK</strong> in the Windows dialog to apply changes back to canonical <code>.dtsx</code> XML, or <strong>Cancel</strong> to leave the package untouched. If the dialog is hidden behind another window or stops responding, use the recovery controls below.
        </p>

        {feedback && <div
          className={`ssis-winforms-feedback tone-${feedback.tone}`}
          role="status"
          aria-live="polite"
        >
          <Icon name={feedback.tone === 'warn' ? 'warning' : 'info'} />
          <span>{feedback.text}</span>
        </div>}
      </div>

      <div className="connection-footer ssis-winforms-footer">
        <button
          type="button"
          className="ui-button ssis-winforms-danger"
          disabled={busy}
          onClick={() => { void handleForceClose() }}
        >
          <Icon name="circle-slash" />
          <span>{forcing ? 'Force-Closing…' : 'Force-Close WinForms Host'}</span>
        </button>
        <span className="dialog-footer-spacer" />
        <button
          ref={bringBtnRef}
          type="button"
          className="ui-button primary"
          disabled={bringing || busy}
          onClick={() => { void handleBringToFront() }}
        >
          <Icon name="window" />
          <span>{bringing ? 'Focusing…' : 'Bring Dialog to Front'}</span>
        </button>
      </div>
    </div>
  </div>
}
