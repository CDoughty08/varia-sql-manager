import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { keptAgentText } from '../../../shared/agent/kept'
import { isSqlServerTarget } from '../../../shared/connection-targets'
import type { IconId } from '../../../shared/icons'
import type { CommandArgs, ExternalStore } from '../core/types'
import { useCommandEnabled } from '../core/useCommand'
import { useOptionalWorkbench, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import type { LiveConnection } from '../services/connections'
import type { DocumentSnapshot } from '../services/documents'
import { keptConnectionLabel, matchingServerConnections } from './kept-documents'

const noConnections: readonly LiveConnection[] = Object.freeze([])
export const emptyConnections: ExternalStore<readonly LiveConnection[]> = { getSnapshot: () => noConnections, subscribe: () => () => {} }
const noDocuments: DocumentSnapshot = Object.freeze({ documents: Object.freeze([]), activeId: '', busy: false })
export const emptyDocuments: ExternalStore<DocumentSnapshot> = { getSnapshot: () => noDocuments, subscribe: () => () => {} }

/** Live SQL Server connections on `server` (or the tab's registered target server / displayName) that own a durable target. */
export function liveRebindCandidates(
  workbench: {
    readonly targets?: { targetForConnection(id: string): string | undefined }
    readonly documents?: { get(id: string): { readonly targetId?: string } | undefined }
    readonly connectionTargets?: { get(id: string): { readonly options: Parameters<typeof isSqlServerTarget>[0]['options'] } | undefined }
  } | null | undefined,
  connections: readonly LiveConnection[],
  server: string,
  documentId?: string
): LiveConnection[] {
  const targets = workbench?.targets
  if (!targets) return []
  const targetId = documentId ? workbench.documents?.get(documentId)?.targetId : undefined
  const registered = targetId ? workbench.connectionTargets?.get(targetId) : undefined
  const registeredServer = registered && isSqlServerTarget(registered) ? registered.options.server : undefined
  return matchingServerConnections(connections, server, registeredServer).filter(connection => !!targets.targetForConnection(connection.id))
}

/** Context a restored Agent document gives `DocumentState` so the chip's popover can attach to a live connection or open Connect. */
export interface KeptDocumentTarget {
  readonly documentId: string
  readonly server: string
  readonly noun: string
  readonly isLive: () => boolean
}

interface Props {
  readonly progress?: string
  /** What the last save left on the server is not read back yet. */
  readonly unread?: boolean
  /** What the person does about that, where it is not Reload before editing on. */
  readonly unreadLabel?: string
  /** The unsaved changes are last session's, on the object as read then: what they wait for. */
  readonly kept?: string
  /** The restored document's identity, so the chip's popover can offer Use this connection or Connect when disconnected. */
  readonly keptTarget?: KeptDocumentTarget
  /** False while the document's server is not connected (useDocumentLive): the header says so, with Reconnect. A document that gives it has the
   *  room of that chip all along. */
  readonly live?: boolean
  /** Why nothing in the document can change, known once it is read: a chip, as a line above the page would push the page down. */
  readonly readOnly?: string
  /** The longest words the object's own state (`children`) usually says, where a read brings it: it has their room from the start. */
  readonly room?: string
  /** Whether that state is still to come; by default while there are no `children`. */
  readonly awaited?: boolean
  readonly children?: ReactNode
}
export const disconnectedText = 'The server was disconnected. This is what was last read from it, and your changes stay here.'
/** The same of a page that follows the server and holds no changes: the overview and a run keep what they read, and the lists of Job
 *  Activity Monitor and the Log File Viewer go with the connection. */
export const disconnectedViewText = 'The server was disconnected. This is what was last read from it.'
export const disconnectedListText = 'The server was disconnected. The list is read again once it is back.'

/** Whether the document's server is connected, kept current: a disconnect changes nothing of the document's own. */
export function useDocumentLive(service: { live(id: string): boolean } | { isLive(id: string): boolean }, id: string): boolean {
  const { connections, documents } = useWorkbench()
  const subscribe = useCallback((listener: () => void) => {
    const stops = [connections.subscribe(listener), documents.subscribe(listener)]
    return () => stops.forEach(stop => stop())
  }, [connections, documents])
  const live = () => 'isLive' in service ? service.isLive(id) : service.live(id)
  return useSyncExternalStore(subscribe, live, live)
}
/** The last save is not read back, and no read is under way that may still do it (as after every save): the header says so until one lands. */
export const unreadNotice = (state: { readonly unread?: boolean; readonly phase: string; readonly busy?: string }): boolean => !!state.unread && !state.busy && state.phase !== 'loading'
/** What a document reopened with last session's changes waits for: its server, or once connected a read that lands. */
export const keptNotice = (state: { readonly restored?: true; readonly server: string }, noun: string, live: boolean): string | undefined =>
  !state.restored ? undefined : live ? keptAgentText.notReread(noun) : keptAgentText.restored(noun, state.server)

/**
 * Shared popover body for disconnected restored Agent documents and Table Designer drafts: offers `Use this connection`
 * when one or more live SQL Server connections match the server name (with a picker when multiple match, showing logins),
 * and beside it the way to the server the document was on: `Reconnect…` while that is still in Object Explorer, else `Connect`,
 * with that server filled in. Never rebinds silently by server name alone.
 */
export function KeptRebindPopoverContent({
  documentId,
  server,
  isLive,
  disconnectedText,
  connectedText,
  attachText,
  dismiss,
  warningIcon = false
}: {
  readonly documentId: string
  readonly server: string
  readonly isLive: () => boolean
  readonly disconnectedText: string
  readonly connectedText: string
  readonly attachText: (count: number) => string
  readonly dismiss: () => void
  readonly warningIcon?: boolean
}) {
  const workbench = useOptionalWorkbench()
  const connections = useServiceSnapshot(workbench?.connections ?? emptyConnections)
  useServiceSnapshot(workbench?.documents ?? emptyDocuments)
  const selectId = useId()
  const live = isLive()
  const candidates = !live ? liveRebindCandidates(workbench, connections, server, documentId) : []
  const [chosenId, setChosenId] = useState('')
  const targetId = workbench?.documents?.get(documentId)?.targetId
  const remembered = targetId ? connections.find(connection => connection.targetId === targetId && connection.inExplorer !== false) : undefined
  const selectedConnection = candidates.find(item => item.id === chosenId) ?? candidates[0]
  const summary = live ? connectedText : candidates.length > 0 ? attachText(candidates.length) : disconnectedText
  return <>
    {warningIcon
      ? <div className="agent-suspend-pop-head"><Icon name="warning" className="state-chip-popover-icon" /><p className="agent-suspend-pop-summary">{summary}</p></div>
      : <p className="table-designer-chip-detail">{summary}</p>}
    {!live && candidates.length === 1 && <p className="kept-connection-identity">{keptConnectionLabel(candidates[0])}</p>}
    {!live && candidates.length > 1 && <label className="fleet-config-row kept-connection-picker" htmlFor={selectId}>
      <span>Connection</span>
      <select id={selectId} aria-label="Connection" value={selectedConnection?.id ?? ''} onChange={event => setChosenId(event.target.value)}>
        {candidates.map(connection => <option key={connection.id} value={connection.id}>{keptConnectionLabel(connection)}</option>)}
      </select>
    </label>}
    {!live && (workbench?.targets || workbench?.events) && <div className="agent-suspend-pop-actions">
      {selectedConnection && workbench?.targets && <button type="button" className="primary" title={`Attach to ${keptConnectionLabel(selectedConnection)}`}
        onClick={() => { dismiss(); workbench.targets.rebindKeptDocument(documentId, selectedConnection.id) }}>Use this connection</button>}
      {remembered ? <ReconnectKept connectionId={remembered.id} server={server} primary={!selectedConnection} dismiss={dismiss} />
        : workbench?.events && <button type="button" className={selectedConnection ? undefined : 'primary'}
        onClick={() => { dismiss(); workbench.events.emit({ type: 'kept.connectRequested', tabId: documentId, server }) }}>Connect</button>}
    </div>}
  </>
}

/** Connects a kept document's own server again, whichever document is active, with the account its connection remembers. */
function ReconnectKept({ connectionId, server, primary, dismiss }: { readonly connectionId: string; readonly server: string; readonly primary: boolean; readonly dismiss: () => void }) {
  const { commands } = useWorkbench()
  const args = useMemo((): CommandArgs => ({
    keepFocus: true,
    target: { kind: 'explorer', node: { id: 0, kind: 'server', connectionId, ref: { type: 'object', object: { kind: 'server' } }, label: server, lost: true } }
  }), [connectionId, server])
  const enabled = useCommandEnabled('connection.reconnect', args)
  return <button type="button" className={primary ? 'primary' : undefined} disabled={!enabled}
    onClick={() => { dismiss(); void commands.execute('connection.reconnect', args, 'toolbar') }}><Icon name="plug" />Reconnect…</button>
}

/**
 * A document's state in its header: the object's own, or that it waits for its server or a Reload, and beside it what
 * the document is doing. The progress is drawn in the room the header has left over, or as its spinner alone in the gap before
 * the controls, so a read or a save moves neither the title nor anything below, and an idle header gives nothing up for it.
 * A state that comes with the read has its `room` from the start, and the read's progress stands there until it does. What the document
 * waits for stands in that room as well, which is never less than the Disconnected chip's: a server that goes or comes back leaves the title where it is.
 * Only a header too tight for the whole title gives up that room while it is empty, and its title then makes way for the chip's icon.
 * Read-only follows the state. A document without one of its own says it before that room, which is empty or grows with the progress there.
 */
export default function DocumentState({ progress, unread, unreadLabel = 'Reload to edit', kept, keptTarget, live, readOnly, room, children, awaited = !children }: Props) {
  const doing = <span className="document-progress">{progress && <StatusPill tone="running" label={progress} title={progress} />}</span>
  const notice = kept ? keptTarget ? <KeptChip target={keptTarget} /> : <NoticeChip {...keptChip} text={kept} />
    : live === false ? <DisconnectedChip text={disconnectedText} />
    : unread ? <StatusPill tone="warning" label={unreadLabel} title={`${unreadLabel}: this could not be read again after the last save, so it may not show what the server has now.`} />
    : undefined
  const hasRoom = room !== undefined || live !== undefined
  const inRoom = hasRoom && awaited && !notice
  const hasState = room !== undefined || !!children
  // The reasons that are also errors of their own begin with the word the chip already says.
  const readOnlyChip = readOnly && <NoticeChip label="Read-only" about="Read-only" text={readOnly.replace(/^Read-only\. /, '')} icon="lock" />
  return <>
    {!hasState && readOnlyChip}
    {hasRoom ? <span className="document-state-room" data-room={room} data-notice={live === undefined ? undefined : disconnectedLabel}>{notice ?? children}{inRoom && doing}</span> : notice ?? children}
    {hasState && readOnlyChip}
    {!inRoom && doing}
    <span className="visually-hidden" role="status">{progress ?? (live === false && !kept ? disconnectedText : '')}</span>
  </>
}
const disconnectedLabel = 'Disconnected'
const keptChip = { label: 'Kept from last session', about: 'Unsaved changes from last session' }

function KeptChip({ target }: { readonly target: KeptDocumentTarget }) {
  const [open, setOpen] = useState(false)
  const workbench = useOptionalWorkbench()
  const connections = useServiceSnapshot(workbench?.connections ?? emptyConnections)
  useServiceSnapshot(workbench?.documents ?? emptyDocuments)
  const live = target.isLive()
  const candidates = !live ? liveRebindCandidates(workbench, connections, target.server, target.documentId) : []
  const disconnectedText = keptAgentText.restored(target.noun, target.server)
  const connectedText = keptAgentText.notReread(target.noun)
  const attachText = (count: number) => keptAgentText.restoredAttach(target.noun, target.server, count)
  const triggerTitle = live ? connectedText : candidates.length > 0 ? attachText(candidates.length) : disconnectedText
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={triggerTitle}
    popoverAriaLabel={keptChip.about} autoFocusOnKeyboard onFocusLost={() => workbench?.documents.focusAfterRead(target.documentId)}
    triggerContent={<><Icon name="warning" /><span>{keptChip.label}</span></>}>
    {dismiss => <KeptRebindPopoverContent documentId={target.documentId} server={target.server} isLive={target.isLive}
      disconnectedText={disconnectedText} connectedText={connectedText} attachText={attachText} dismiss={dismiss} warningIcon />}
  </StateChipPopover>
}

interface NoticeAction {
  readonly label: string
  readonly icon?: IconId
  readonly title?: string
  readonly disabled?: boolean
  readonly run: () => void
}
/** What a document waits for, as a chip in its header whose popover says it in full: nothing below the header moves. It goes by itself once that
 *  has come, and the focus it had goes to its document, or where `onFocusLost` places it. */
export function NoticeChip({ label, about, text, icon = 'warning', action, onFocusLost }: { readonly label: string; readonly about: string; readonly text: string; readonly icon?: IconId; readonly action?: NoticeAction; readonly onFocusLost?: () => void }) {
  const documents = useOptionalWorkbench()?.documents
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={text}
    popoverAriaLabel={about} autoFocusOnKeyboard onFocusLost={onFocusLost ?? (() => documents?.focusAfterRead(documents.getSnapshot().activeId))}
    triggerContent={<><Icon name={icon} /><span>{label}</span></>}>
    {dismiss => <>
      <div className="agent-suspend-pop-head"><Icon name={icon} className="state-chip-popover-icon" /><p className="agent-suspend-pop-summary">{text}</p></div>
      {action && <div className="agent-suspend-pop-actions"><button type="button" disabled={action.disabled} title={action.title} onClick={() => { dismiss(); action.run() }}>
        {action.icon && <Icon name={action.icon} />}{action.label}
      </button></div>}
    </>}
  </StateChipPopover>
}

/** The mark every Agent document shows in place of its live state while its server is not connected: Reconnect connects it again. */
export function DisconnectedChip({ label = disconnectedLabel, text }: { readonly label?: string; readonly text: string }) {
  const { commands } = useWorkbench()
  const enabled = useCommandEnabled('connection.reconnect')
  return <NoticeChip label={label} about="Server disconnected" text={text} action={{ label: 'Reconnect…', icon: 'plug', disabled: !enabled, run: () => void commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar') }} />
}
