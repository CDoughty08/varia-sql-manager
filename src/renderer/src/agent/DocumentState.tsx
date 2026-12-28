import { useId, useState, type ReactNode } from 'react'
import { keptAgentText } from '../../../shared/agent/kept'
import { isSqlServerTarget } from '../../../shared/connection-targets'
import type { IconId } from '../../../shared/icons'
import { useOptionalWorkbench, useServiceSnapshot } from '../core/WorkbenchContext'
import type { ExternalStore } from '../core/types'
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
  readonly children?: ReactNode
}
/** The last save is not read back, and no read is under way that may still do it (as after every save): the header says so until one lands. */
export const unreadNotice = (state: { readonly unread?: boolean; readonly phase: string; readonly busy?: string }): boolean => !!state.unread && !state.busy && state.phase !== 'loading'
/** What a document reopened with last session's changes waits for: its server, or once connected a read that lands. */
export const keptNotice = (state: { readonly restored?: true; readonly server: string }, noun: string, live: boolean): string | undefined =>
  !state.restored ? undefined : live ? keptAgentText.notReread(noun) : keptAgentText.restored(noun, state.server)

/**
 * Shared popover body for disconnected restored Agent documents and Table Designer drafts: offers `Use this connection`
 * when one or more live SQL Server connections match the server name (with a picker when multiple match, showing logins),
 * or `Connect` when none do. Never rebinds silently by server name alone.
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
      {workbench?.events && <button type="button" className={selectedConnection ? undefined : 'primary'}
        onClick={() => { dismiss(); workbench.events.emit({ type: 'kept.connectRequested', tabId: documentId, server }) }}>Connect</button>}
    </div>}
  </>
}

/**
 * An Agent document's state in its header: the object's own, or that it waits for its server or a Reload, and beside it what
 * the document is doing. The progress is drawn in the room the header has left over, or as its spinner alone in the gap before
 * the controls, so a read or a save moves neither the title nor anything below, and an idle header gives nothing up for it.
 */
export default function DocumentState({ progress, unread, unreadLabel = 'Reload to edit', kept, keptTarget, children }: Props) {
  return <>
    {kept
      ? keptTarget
        ? <KeptChip target={keptTarget} />
        : <NoticeChip label="Kept from last session" about="Unsaved changes from last session" text={kept} />
      : unread ? <StatusPill tone="warning" label={unreadLabel} title={`${unreadLabel}: this could not be read again after the last save, so it may not show what the server has now.`} />
      : children}
    <span className="document-progress">{progress && <StatusPill tone="running" label={progress} title={progress} />}</span>
    <span className="visually-hidden" role="status">{progress ?? ''}</span>
  </>
}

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
    popoverAriaLabel="Unsaved changes from last session" autoFocusOnKeyboard
    triggerContent={<><Icon name="warning" /><span>Kept from last session</span></>}>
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
/** What a document waits for, as a chip in its header whose popover says it in full: nothing below the header moves. */
export function NoticeChip({ label, about, text, action }: { readonly label: string; readonly about: string; readonly text: string; readonly action?: NoticeAction }) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={text}
    popoverAriaLabel={about} autoFocusOnKeyboard
    triggerContent={<><Icon name="warning" /><span>{label}</span></>}>
    {dismiss => <>
      <div className="agent-suspend-pop-head"><Icon name="warning" className="state-chip-popover-icon" /><p className="agent-suspend-pop-summary">{text}</p></div>
      {action && <div className="agent-suspend-pop-actions"><button type="button" disabled={action.disabled} title={action.title} onClick={() => { dismiss(); action.run() }}>
        {action.icon && <Icon name={action.icon} />}{action.label}
      </button></div>}
    </>}
  </StateChipPopover>
}
