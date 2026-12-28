import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react'
import { keptAgentText } from '../../../shared/agent/kept'
import type { IconId } from '../../../shared/icons'
import { useCommandEnabled } from '../core/useCommand'
import { useOptionalWorkbench, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'

interface Props {
  readonly progress?: string
  /** What the last save left on the server is not read back yet. */
  readonly unread?: boolean
  /** What the person does about that, where it is not Reload before editing on. */
  readonly unreadLabel?: string
  /** The unsaved changes are last session's, on the object as read then: what they wait for. */
  readonly kept?: string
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
 * A document's state in its header: the object's own, or that it waits for its server or a Reload, and beside it what
 * the document is doing. The progress is drawn in the room the header has left over, or as its spinner alone in the gap before
 * the controls, so a read or a save moves neither the title nor anything below, and an idle header gives nothing up for it.
 * A state that comes with the read has its `room` from the start, and the read's progress stands there until it does. What the document
 * waits for stands in that room as well, which is never less than the Disconnected chip's: a server that goes or comes back leaves the title where it is.
 * Only a header too tight for the whole title gives up that room while it is empty, and its title then makes way for the chip's icon.
 * Read-only follows the state. A document without one of its own says it before that room, which is empty or grows with the progress there.
 */
export default function DocumentState({ progress, unread, unreadLabel = 'Reload to edit', kept, live, readOnly, room, children, awaited = !children }: Props) {
  const doing = <span className="document-progress">{progress && <StatusPill tone="running" label={progress} title={progress} />}</span>
  const notice = kept ? live !== false ? <NoticeChip {...keptChip} text={kept} /> : <ReconnectChip {...keptChip} text={kept} />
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

/** The mark every Agent document shows in place of its live state while its server is not connected. */
export function DisconnectedChip({ label = disconnectedLabel, text }: { readonly label?: string; readonly text: string }) {
  return <ReconnectChip label={label} about="Server disconnected" text={text} />
}

/** A NoticeChip about the document's server being gone: Reconnect connects it again. */
export function ReconnectChip(props: { readonly label: string; readonly about: string; readonly text: string }) {
  const { commands } = useWorkbench()
  const enabled = useCommandEnabled('connection.reconnect')
  return <NoticeChip {...props} action={{ label: 'Reconnect…', icon: 'plug', disabled: !enabled, run: () => void commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar') }} />
}
