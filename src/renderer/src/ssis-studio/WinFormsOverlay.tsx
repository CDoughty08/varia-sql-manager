import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  SsisWinFormsActiveSession,
  SsisWinFormsBringToFrontResult,
  SsisWinFormsForceCloseResult
} from '../../../shared/ssis-studio/winforms'
import Icon from '../Icon'
import { useToastClearance } from '../kit/toast-clearance'

export interface WinFormsOverlayProps {
  readonly sessions?: readonly SsisWinFormsActiveSession[]
  /** Single-session convenience prop; prefer `sessions`. */
  readonly session?: SsisWinFormsActiveSession
  readonly onBringToFront: (sessionId?: string) => Promise<SsisWinFormsBringToFrontResult>
  readonly onForceClose: (sessionId?: string) => Promise<SsisWinFormsForceCloseResult>
  readonly defaultExpanded?: boolean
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
  if (state === 'opening') return { tone: 'info', icon: 'loading', spin: true, label: 'Starting host' }
  if (state === 'saving') return { tone: 'ok', icon: 'loading', spin: true, label: 'Applying XML' }
  if (state === 'closing') return { tone: 'warn', icon: 'loading', spin: true, label: 'Closing host' }
  return { tone: 'info', icon: 'window', spin: false, label: 'Dialog active' }
}

/**
 * Calm Pro non-blocking floating status chip & expandable session popover displayed while one or more native Windows
 * WinForms `IDtsTaskUI` / `IDtsComponentUI` editors are active in `Varia.SsisHost`.
 *
 * Option C UX invariants:
 * - Never mounts a full-window blocking backdrop or `aria-modal="true"` dialog: Varia remains fully usable and
 *   editors for other packages can open side by side.
 * - Never steals keyboard/OS focus on mount or session updates so native WinForms activation stays clean (#1728).
 * - Provides per-session Bring Dialog to Front and Force-Close recovery controls, plus Force-Close All when > 1 active.
 */
export default function WinFormsOverlay({
  sessions,
  session,
  onBringToFront,
  onForceClose,
  defaultExpanded = false
}: WinFormsOverlayProps) {
  const activeSessions = useMemo(
    () => (sessions && sessions.length > 0 ? sessions : session ? [session] : []),
    [sessions, session]
  )
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [bringingId, setBringingId] = useState<string | null>(null)
  const [forcingId, setForcingId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ readonly tone: 'info' | 'warn'; readonly text: string } | null>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useRef(true)
  const popoverId = useId()

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useToastClearance(dockRef, activeSessions.length > 0, 'window')

  if (activeSessions.length === 0) return null

  const primary = activeSessions[activeSessions.length - 1]!
  const anySpinning = activeSessions.some(s => s.state === 'opening' || s.state === 'saving' || s.state === 'closing')
  const primaryPill = statusPillFor(primary.state)

  const handleBringToFront = async (targetSession: SsisWinFormsActiveSession) => {
    const busy = forcingId !== null || targetSession.state === 'closing' || targetSession.state === 'saving'
    if (bringingId !== null || busy) return
    setBringingId(targetSession.sessionId)
    setFeedback(null)
    try {
      const res = await onBringToFront(targetSession.sessionId)
      if (!aliveRef.current) return
      if (res.focused) {
        setFeedback({ tone: 'info', text: 'Brought the Windows SSIS editor to the foreground.' })
      } else if (res.active && !res.hasWindow) {
        setExpanded(true)
        setFeedback({ tone: 'warn', text: 'The Windows SSIS editor is still initializing. Try again in a moment, or force-close the host if it is stuck.' })
      } else {
        setExpanded(true)
        setFeedback({ tone: 'warn', text: 'Could not focus the Windows SSIS editor. Use Force-Close Windows SSIS Editor to recover.' })
      }
    } catch (error) {
      if (!aliveRef.current) return
      setExpanded(true)
      setFeedback({ tone: 'warn', text: error instanceof Error ? error.message : 'Could not reach Varia.SsisHost.' })
    } finally {
      if (aliveRef.current) setBringingId(null)
    }
  }

  const handleForceClose = async (targetSession?: SsisWinFormsActiveSession) => {
    if (forcingId !== null) return
    if (targetSession && (targetSession.state === 'closing' || targetSession.state === 'saving')) return
    if (!targetSession && activeSessions.some(s => s.state === 'closing' || s.state === 'saving')) return
    const key = targetSession ? targetSession.sessionId : '__all__'
    setForcingId(key)
    setFeedback({
      tone: 'warn',
      text: targetSession && activeSessions.length > 1
        ? `Closing "${targetSession.targetName}" in Varia.SsisHost…`
        : 'Terminating Varia.SsisHost and clearing active Windows SSIS editors…'
    })
    try {
      await onForceClose(targetSession?.sessionId)
    } catch (error) {
      if (!aliveRef.current) return
      setFeedback({ tone: 'warn', text: error instanceof Error ? error.message : 'Could not force-close the Windows SSIS editor.' })
    } finally {
      if (aliveRef.current) setForcingId(null)
    }
  }

  const handlePopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setExpanded(false)
      chipRef.current?.focus({ preventScroll: true })
    }
  }

  return <div
    ref={dockRef}
    className="ssis-winforms-dock"
    data-ssis-winforms-overlay="true"
  >
    {expanded && <div
      id={popoverId}
      className="ssis-winforms-popover"
      role="region"
      aria-label="Active Windows SSIS Editors"
      data-ssis-winforms-popover="true"
      onKeyDown={handlePopoverKeyDown}
    >
      <div className="ssis-winforms-popover-head">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true">
            <Icon name="ssis-host" />
          </span>
          <strong className="ssis-winforms-popover-title">
            {activeSessions.length === 1 ? 'Windows SSIS Editor Active' : `${activeSessions.length} Windows SSIS Editors Active`}
          </strong>
        </div>
        <button
          type="button"
          className="ui-button icon-button"
          aria-label="Collapse Windows SSIS editor panel"
          onClick={() => setExpanded(false)}
        >
          <Icon name="close" />
        </button>
      </div>

      <div className="ssis-winforms-session-list">
        {activeSessions.map(item => {
          const pill = statusPillFor(item.state)
          const itemBusy = forcingId !== null || item.state === 'closing' || item.state === 'saving'
          const itemBringing = bringingId === item.sessionId
          const itemForcing = forcingId === item.sessionId || forcingId === '__all__'
          return <div key={item.sessionId} className="ssis-winforms-target-card" data-ssis-winforms-session={item.sessionId}>
            <div className="ssis-winforms-target-head">
              <span className="ssis-winforms-target-icon" aria-hidden="true">
                <Icon name={item.targetKind === 'component' ? 'ssis-dataflow' : 'ssis-controlflow'} />
              </span>
              <div className="ssis-winforms-target-copy">
                <strong className="ssis-winforms-target-name">{item.targetName}</strong>
                <div className="ssis-winforms-target-meta">
                  <span>Package: {item.packageName}</span>
                  <span>Host: Varia.SsisHost (net48 x64)</span>
                </div>
              </div>
              <span className={`ssis-pill ${pill.tone}`}>
                <Icon name={pill.icon} spin={pill.spin} />
                <span>{pill.label}</span>
              </span>
            </div>
            <div className="ssis-winforms-pills">
              <span className="ssis-pill neutral">{item.targetTypeLabel}</span>
              <span className="ssis-pill info">{item.targetKind === 'component' ? 'Data Flow Component (IDtsComponentUI)' : 'Control Flow Task (IDtsTaskUI)'}</span>
              <span className="ssis-pill accent">{formatSqlBand(item.targetBand)}</span>
            </div>
            <div className="ssis-winforms-card-actions">
              <button
                type="button"
                className="ui-button ssis-winforms-danger"
                disabled={itemBusy}
                onClick={() => { void handleForceClose(item) }}
              >
                <Icon name="circle-slash" />
                <span>{itemForcing ? 'Force-Closing…' : 'Force-Close Windows SSIS Editor'}</span>
              </button>
              <span className="dialog-footer-spacer" />
              <button
                type="button"
                className="ui-button primary"
                disabled={itemBringing || itemBusy}
                onClick={() => { void handleBringToFront(item) }}
              >
                <Icon name="window" />
                <span>{itemBringing ? 'Focusing…' : 'Bring Dialog to Front'}</span>
              </button>
            </div>
          </div>
        })}
      </div>

      <p className="field-note ssis-winforms-note">
        Varia stays usable while Windows SSIS editors are open. You can open editors for other packages side by side; each package allows one writable native editor at a time.
      </p>

      {feedback && <div
        className={`ssis-winforms-feedback tone-${feedback.tone}`}
        role="status"
        aria-live="polite"
      >
        <Icon name={feedback.tone === 'warn' ? 'warning' : 'info'} />
        <span>{feedback.text}</span>
      </div>}

      {activeSessions.length > 1 && <div className="ssis-winforms-popover-footer">
        <button
          type="button"
          className="ui-button ssis-winforms-danger"
          disabled={forcingId !== null || activeSessions.some(s => s.state === 'closing' || s.state === 'saving')}
          onClick={() => { void handleForceClose() }}
        >
          <Icon name="circle-slash" />
          <span>{forcingId === '__all__' ? 'Force-Closing Host…' : 'Force-Close All Host Editors'}</span>
        </button>
      </div>}
    </div>}

    <div className="ssis-winforms-chip-bar" data-ssis-winforms-chip="true">
      <button
        ref={chipRef}
        type="button"
        className="ssis-winforms-chip"
        aria-expanded={expanded}
        aria-controls={popoverId}
        title={expanded ? 'Hide Windows SSIS editor controls' : 'Show Windows SSIS editor controls'}
        onClick={() => setExpanded(prev => !prev)}
      >
        <Icon name={anySpinning ? 'loading' : 'ssis-host'} spin={anySpinning} />
        <span className="ssis-winforms-chip-label">
          {activeSessions.length === 1
            ? `Windows SSIS Editor: ${primary.targetName}`
            : `${activeSessions.length} Windows SSIS Editors`}
        </span>
        <span className={`ssis-pill ${primaryPill.tone}`}>{primaryPill.label}</span>
        <Icon name={expanded ? 'chevron-down' : 'chevron-up'} />
      </button>
      {activeSessions.length === 1 && <button
        type="button"
        className="ssis-winforms-chip-action"
        disabled={bringingId !== null || forcingId !== null || primary.state === 'closing' || primary.state === 'saving'}
        title="Bring Windows SSIS editor to front"
        aria-label="Bring Dialog to Front"
        onClick={() => { void handleBringToFront(primary) }}
      >
        <Icon name="window" />
      </button>}
    </div>
  </div>
}
