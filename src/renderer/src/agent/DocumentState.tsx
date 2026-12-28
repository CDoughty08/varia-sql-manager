import { useState, type ReactNode } from 'react'
import { keptAgentText } from '../../../shared/agent/kept'
import type { IconId } from '../../../shared/icons'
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
  /** Why nothing in the document can change, known once it is read: a chip, as a line above the page would push the page down. */
  readonly readOnly?: string
  /** The longest words the object's own state (`children`) usually says, where a read brings it: it has their room from the start. */
  readonly room?: string
  /** Whether that state is still to come; by default while there are no `children`. */
  readonly awaited?: boolean
  readonly children?: ReactNode
}
/** The last save is not read back, and no read is under way that may still do it (as after every save): the header says so until one lands. */
export const unreadNotice = (state: { readonly unread?: boolean; readonly phase: string; readonly busy?: string }): boolean => !!state.unread && !state.busy && state.phase !== 'loading'
/** What a document reopened with last session's changes waits for: its server, or once connected a read that lands. */
export const keptNotice = (state: { readonly restored?: true; readonly server: string }, noun: string, live: boolean): string | undefined =>
  !state.restored ? undefined : live ? keptAgentText.notReread(noun) : keptAgentText.restored(noun, state.server)

/**
 * An Agent document's state in its header: the object's own, or that it waits for its server or a Reload, and beside it what
 * the document is doing. The progress is drawn in the room the header has left over, or as its spinner alone in the gap before
 * the controls, so a read or a save moves neither the title nor anything below, and an idle header gives nothing up for it.
 * A state that comes with the read has its `room` from the start, and the read's progress stands there until it does.
 */
export default function DocumentState({ progress, unread, unreadLabel = 'Reload to edit', kept, readOnly, room, children, awaited = !children }: Props) {
  const doing = <span className="document-progress">{progress && <StatusPill tone="running" label={progress} title={progress} />}</span>
  const inRoom = room !== undefined && awaited && !kept && !unread
  return <>
    {kept ? <NoticeChip label="Kept from last session" about="Unsaved changes from last session" text={kept} />
      : unread ? <StatusPill tone="warning" label={unreadLabel} title={`${unreadLabel}: this could not be read again after the last save, so it may not show what the server has now.`} />
      : room !== undefined ? <span className="document-state-room" data-room={room}>{children}{inRoom && doing}</span>
      : children}
    {/* The reasons that are also errors of their own begin with the word the chip already says. */}
    {readOnly && <NoticeChip label="Read-only" about="Read-only" text={readOnly.replace(/^Read-only\. /, '')} icon="lock" />}
    {!inRoom && doing}
    <span className="visually-hidden" role="status">{progress ?? ''}</span>
  </>
}

interface NoticeAction {
  readonly label: string
  readonly icon?: IconId
  readonly title?: string
  readonly disabled?: boolean
  readonly run: () => void
}
/** What a document waits for, as a chip in its header whose popover says it in full: nothing below the header moves. */
export function NoticeChip({ label, about, text, icon = 'warning', action }: { readonly label: string; readonly about: string; readonly text: string; readonly icon?: IconId; readonly action?: NoticeAction }) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={text}
    popoverAriaLabel={about} autoFocusOnKeyboard
    triggerContent={<><Icon name={icon} /><span>{label}</span></>}>
    {dismiss => <>
      <div className="agent-suspend-pop-head"><Icon name={icon} className="state-chip-popover-icon" /><p className="agent-suspend-pop-summary">{text}</p></div>
      {action && <div className="agent-suspend-pop-actions"><button type="button" disabled={action.disabled} title={action.title} onClick={() => { dismiss(); action.run() }}>
        {action.icon && <Icon name={action.icon} />}{action.label}
      </button></div>}
    </>}
  </StateChipPopover>
}
