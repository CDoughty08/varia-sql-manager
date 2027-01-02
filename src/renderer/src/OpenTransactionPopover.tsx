import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { TransactionActionKind } from '../../shared/contracts'
import type { ProviderId } from '../../shared/providers'
import Icon from './Icon'
import StateChipPopover from './kit/StateChipPopover'
import { useTicker } from './core/useTicker'
import { windows } from './core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { promptHolds } from './editor/actions'
import { hasActiveTransaction, liveQuerySession, liveQueryTransaction, type TransactionIndicatorState } from './services/queries'
import { queryConnectionPresentation } from './query-connection'

const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }

/** A transaction action's button: its spinner lies over its own label while it runs, so nothing in the popover moves. */
function ActionButton({ label, primary, busy, disabled, onRun }: { readonly label: string; readonly primary?: boolean; readonly busy: boolean; readonly disabled: boolean; readonly onRun: (button: HTMLButtonElement) => void }) {
  return <button type="button" className={primary ? 'ui-button primary' : 'ui-button'} data-busy={busy ? '' : undefined} disabled={disabled} onPointerDown={keepFocus} onClick={event => onRun(event.currentTarget)}>
    <span className="query-txn-action-label">{label}</span>
    {busy && <Icon name="loading" spin />}
  </button>
}

/** Whether the popover holding `button` has the focus, or had it and it went nowhere; false once the user moved on. */
const focusLost = (button: HTMLButtonElement): boolean => {
  const doc = button.ownerDocument, active = doc.activeElement
  return !active || active === doc.body || !!button.closest('.query-txn-popover')?.contains(active)
}

/** Runs `give` if the focus is lost: now, or, when the user has gone to another window, as they come back to this one. */
function returnFocus(button: HTMLButtonElement, give: () => void): void {
  if (!focusLost(button)) return
  const view = button.ownerDocument.defaultView
  if (!view || windows.active() === view) give()
  else view.addEventListener('focus', () => { if (focusLost(button)) give() }, { once: true })
}

export function formatElapsedMmSs(openedAt: number, now: number): string {
  const totalSeconds = Math.max(0, Math.floor((now - openedAt) / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

export interface OpenTransactionChipProps {
  readonly transaction: TransactionIndicatorState | undefined
  readonly provider?: ProviderId
  readonly serverLabel?: string
  readonly database?: string
  readonly spid?: number
  readonly running: boolean
  readonly busy?: boolean
  readonly readOnlyLocked?: boolean
  readonly placement: 'below' | 'above'
  readonly variant?: 'toolbar' | 'status'
  readonly onInspect: () => void | Promise<void>
  readonly onAction: (action: TransactionActionKind) => Promise<string | undefined>
  readonly onCopyRollback: () => void
  readonly onProbeSettings?: () => void
  readonly onEndSession?: () => void
  /** The transaction ended, or its session did, and its popover went with the focus: the query takes it back. */
  readonly onReturnFocus?: () => void
}

export function OpenTransactionChip({
  transaction, provider, serverLabel, database, spid, running, busy = false, readOnlyLocked = false,
  placement, variant = 'toolbar', onInspect, onAction, onCopyRollback, onProbeSettings, onEndSession, onReturnFocus
}: OpenTransactionChipProps) {
  const [open, setOpen] = useState(false)
  const [inspecting, setInspecting] = useState(false)
  const [openedUnknown, setOpenedUnknown] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // A live SQL Server session can lack permission to observe its own transaction from another connection.
  // Offer a check, but keep action and idle-warning eligibility separate from this indicator.
  const inspectOnly = provider !== 'bigquery' && spid !== undefined && transaction?.tranState === 'unknown' && transaction.tranCount === 0
  const active = inspectOnly || hasActiveTransaction(transaction, provider)
  const openedAt = transaction?.tranState === 'unknown' ? undefined : transaction?.tranOpenedAt
  const shouldTick = active && !!transaction && (open || transaction.tranState === 'open' || transaction.tranState === 'uncommittable') && openedAt !== undefined
  const now = useTicker(shouldTick)

  const toolbarBusy = variant === 'toolbar' && busy
  const prevState = useRef({ active, running, toolbarBusy })
  useEffect(() => () => { if (copyTimer.current !== undefined) clearTimeout(copyTimer.current) }, [])
  useEffect(() => {
    const prev = prevState.current
    prevState.current = { active, running, toolbarBusy }
    if (open && ((!active && prev.active) || (running && !prev.running) || (toolbarBusy && !prev.toolbarBusy))) setOpen(false)
  }, [active, running, toolbarBusy, open])

  // An action disables the popover's actions, and the one with the focus gives it up. Once it failed and that button is back,
  // so is the focus, or on the first action still offered. An action that failed because the session is gone took the popover
  // along, and the query has the focus instead.
  const retry = useRef<HTMLButtonElement>(undefined)
  const actionInFlight = transaction?.actionInFlight
  useEffect(() => {
    const button = retry.current
    if (!button || button.isConnected && (actionInFlight || running || busy)) return
    retry.current = undefined
    if (!button.isConnected) returnFocus(button, () => onReturnFocus?.())
    else if (focusLost(button)) (button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>('button:not(:disabled)') : button)?.focus({ preventScroll: true })
  })

  if (!active || !transaction) return null

  const uncommittable = transaction.tranState === 'uncommittable' || transaction.xactState === 'uncommittable'
  const unknown = transaction.tranState === 'unknown'
  const tone = uncommittable ? 'error' : inspectOnly ? 'info' : 'warning'
  const icon = tone
  const elapsed = openedAt !== undefined ? formatElapsedMmSs(openedAt, now) : undefined
  const countText = transaction.tranCount > 0 ? ` (${transaction.tranCount})` : unknown ? ' (?)' : ''
  const title = uncommittable
    ? `Uncommittable transaction (${transaction.tranCount}) — roll back to clear`
    : inspectOnly
      ? 'Transaction state unknown — check @@TRANCOUNT and XACT_STATE() on this session. This resets @@ROWCOUNT and @@ERROR.'
      : unknown
        ? 'Transaction state unknown — click to inspect or manage'
        : `Open transaction (${transaction.tranCount} ${transaction.tranCount === 1 ? 'level' : 'levels'})${elapsed ? ` · ${elapsed}` : ''}`

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) setOpenedUnknown(inspectOnly)
    if (next && !running) {
      setInspecting(true)
      void Promise.resolve(onInspect()).finally(() => setInspecting(false))
    }
  }

  const runAction = async (action: TransactionActionKind, button: HTMLButtonElement) => {
    // A pointer press leaves focus where it is (keepFocus): in the query, or on another action after a key opened the popover.
    const focused = button.ownerDocument.activeElement
    if (focused && button.parentElement?.contains(focused)) retry.current = focused as HTMLButtonElement
    const err = await onAction(action)
    if (err) return
    retry.current = undefined
    setOpen(false)
    returnFocus(button, () => onReturnFocus?.())
  }

  const handleCopy = () => {
    onCopyRollback()
    setCopied(true)
    if (copyTimer.current !== undefined) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => { setCopied(false) }, 1600)
  }

  const actionsDisabled = running || busy || !!transaction.actionInFlight
  const endSession = provider === 'bigquery' && unknown && onEndSession
  const probeSettings = provider !== 'bigquery' && openedUnknown && onProbeSettings
  const commitDisabled = actionsDisabled || uncommittable || readOnlyLocked
  const xactLabel = transaction.xactState === 'committable'
    ? 'Committable (1)'
    : transaction.xactState === 'uncommittable'
      ? 'Uncommittable (-1)'
      : transaction.xactState === 'none'
        ? 'None (0)'
        : inspecting
          ? 'Checking…'
          : 'Unknown'

  // On the popover's free side: it grows away from its chip, so the actions stay under the pointer.
  const failure = transaction.actionError && <div className="query-txn-error" role="alert">{transaction.actionError}</div>

  return <StateChipPopover
    open={open}
    onOpenChange={handleOpenChange}
    tone={tone}
    placement={placement}
    align={variant === 'toolbar' ? 'start' : 'end'}
    dismissOnOutsideClick
    dismissOnModal
    autoFocusOnKeyboard
    onFocusLost={inspectOnly ? onReturnFocus : undefined}
    triggerOnPointerDown={keepFocus}
    triggerClassName={variant === 'status' ? 'state-chip-trigger query-txn-chip query-txn-status-chip' : 'state-chip-trigger query-txn-chip'}
    triggerTitle={title}
    triggerAriaLabel={title}
    triggerDisabled={variant === 'toolbar' && busy}
    triggerDataAttributes={{ 'data-state': uncommittable ? 'uncommittable' : transaction.tranState }}
    triggerContent={<>
      <Icon name={icon} />
      <span><span className="query-txn-chip-word">TXN</span>{countText}</span>
      {variant === 'toolbar' && elapsed && <span className="query-txn-chip-elapsed"> · {elapsed}</span>}
    </>}
    popoverClassName="query-txn-popover"
    popoverRole="dialog"
    popoverAriaLabel="Open transaction details"
    popoverDataAttributes={{ 'data-state': uncommittable ? 'uncommittable' : transaction.tranState }}
  >
    <div className="query-txn-header">
      <Icon name={icon} className="state-chip-popover-icon" />
      <span>{uncommittable ? 'Uncommittable Transaction' : unknown ? 'Transaction State Unknown' : 'Open Transaction'}</span>
    </div>
    <dl className="query-txn-details">
      {provider !== 'bigquery' && <><dt>@@TRANCOUNT</dt><dd>{unknown && transaction.tranCount === 0 ? 'Unknown' : transaction.tranCount}</dd></>}
      {elapsed && <><dt>Open for</dt><dd>{elapsed}</dd></>}
      {serverLabel && <><dt>{provider === 'bigquery' ? 'Project' : 'Server'}</dt><dd title={serverLabel}>{serverLabel}</dd></>}
      {database && <><dt>{provider === 'bigquery' ? 'Dataset' : 'Database'}</dt><dd title={database}>{database}</dd></>}
      {spid !== undefined && <><dt>SPID</dt><dd>{spid}</dd></>}
      {provider !== 'bigquery' && <><dt>XACT_STATE()</dt><dd>{xactLabel}</dd></>}
    </dl>
    {placement === 'above' && failure}
    {probeSettings && <div className="query-txn-note" role="note">If SQL Server denies access to transaction details, you can check the session after each run. Each check resets @@ROWCOUNT and @@ERROR.</div>}
    {endSession && <div className="query-txn-note" role="note">If BigQuery already rolled back, you can end this session and switch this tab to Fresh each run. Its temporary tables and variables will be lost.</div>}
    {readOnlyLocked && !inspectOnly && <div className="query-txn-note" role="note">Tab is Read-Only — Roll Back or unlock tab to commit</div>}
    <div className="query-txn-actions">
      {probeSettings && <button type="button" className="ui-button" onPointerDown={keepFocus} onClick={() => { setOpen(false); probeSettings() }}>Transaction Probe Settings…</button>}
      {!inspectOnly && <>
        <ActionButton label="Commit" primary={!uncommittable} busy={actionInFlight === 'commit'} disabled={commitDisabled} onRun={button => void runAction('commit', button)} />
        {provider !== 'bigquery' && transaction.tranCount > 1 && <ActionButton label={`Commit All (${transaction.tranCount})`} busy={actionInFlight === 'commitAll'} disabled={commitDisabled} onRun={button => void runAction('commitAll', button)} />}
        <ActionButton label="Roll Back" primary={uncommittable} busy={actionInFlight === 'rollback'} disabled={actionsDisabled} onRun={button => void runAction('rollback', button)} />
        <button type="button" className="ui-button query-txn-copy" data-room="Copy ROLLBACK" onPointerDown={keepFocus} onClick={handleCopy}>{copied ? 'Copied' : 'Copy ROLLBACK'}</button>
        {endSession && <button type="button" className="ui-button" disabled={actionsDisabled} onPointerDown={keepFocus} onClick={() => { setOpen(false); endSession() }}>End Session…</button>}
      </>}
    </div>
    {placement === 'below' && failure}
    <span className="visually-hidden" role="status">{actionInFlight ? actionInFlight === 'rollback' ? 'Rolling back transaction…' : 'Committing transaction…' : ''}</span>
  </StateChipPopover>
}

export default function ConnectedOpenTransactionChip({ tabId, placement, variant = 'toolbar' }: { readonly tabId: string; readonly placement: 'below' | 'above'; readonly variant?: 'toolbar' | 'status' }) {
  const { documents, queries, connections, targets, commands } = useWorkbench()
  const docSnapshot = useServiceSnapshot(documents)
  const doc = docSnapshot.documents.find(item => item.id === tabId)
  const allConnections = useServiceSnapshot(connections)
  const rememberedTargets = useServiceSnapshot(targets)
  const query = useServiceSelector(queries, snapshot => snapshot[tabId])

  if (!doc || doc.multiMode) return null
  const connection = doc.connectionId ? allConnections.find(item => item.id === doc.connectionId) : undefined
  const presentation = queryConnectionPresentation(doc, connection, rememberedTargets.find(target => target.id === doc.targetId))
  const liveConn = presentation.disconnected ? undefined : connection
  const transaction = liveQueryTransaction(query, liveConn)
  const session = liveQuerySession(query, liveConn)
  const serverLabel = connection?.displayName || connection?.server

  return <OpenTransactionChip
    transaction={transaction}
    provider={connection?.providerId ?? doc.provider}
    serverLabel={serverLabel}
    database={doc.database}
    spid={session?.spid}
    running={!!query?.running}
    busy={docSnapshot.busy}
    readOnlyLocked={!!doc.readOnlyLock}
    placement={placement}
    variant={variant}
    onInspect={() => queries.inspectTransaction(tabId)}
    onAction={action => queries.executeTransactionAction(tabId, action)}
    onProbeSettings={() => { void commands.execute('preferences.options', { setting: 'queryExecution.sqlServer.openTransactionFallbackProbe' }, 'toolbar') }}
    onEndSession={() => { void targets.setBigQueryMode(tabId, 'fresh') }}
    onCopyRollback={() => { void window.varia?.writeClipboardText('ROLLBACK TRANSACTION;') }}
    onReturnFocus={() => {
      // This chip's own query: by now the active one can be in another window, which must not come forward.
      const editor = documents.editorOf(tabId)
      if (editor && !promptHolds(editor)) editor.focus()
    }}
  />
}
