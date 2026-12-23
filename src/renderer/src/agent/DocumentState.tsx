import { useState, type ReactNode } from 'react'
import { keptAgentText } from '../../../shared/agent/kept'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'

interface Props {
  readonly progress?: string
  /** The last save went through, but the object could not be read back. */
  readonly unread?: boolean
  /** The unsaved changes are last session's, on the object as read then: what they wait for. */
  readonly kept?: string
  readonly children?: ReactNode
}
/** What a document reopened with last session's changes waits for: its server, or once connected a read that lands. */
export const keptNotice = (state: { readonly restored?: true; readonly server: string }, noun: string, live: boolean): string | undefined =>
  !state.restored ? undefined : live ? keptAgentText.notReread(noun) : keptAgentText.restored(noun, state.server)

/**
 * An Agent document's state in its header: the object's own, or that it waits for its server or a Reload, and beside it what
 * the document is doing. The progress is drawn in the room the header has left over, or as its spinner alone in the gap before
 * the controls, so a read or a save moves neither the title nor anything below, and an idle header gives nothing up for it.
 */
export default function DocumentState({ progress, unread, kept, children }: Props) {
  return <>
    {kept ? <NoticeChip label="Kept from last session" about="Unsaved changes from last session" text={kept} />
      : unread ? <StatusPill tone="warning" label="Reload to edit" title="The last save went through, but the document could not be read again since." />
      : children}
    <span className="document-progress">{progress && <StatusPill tone="running" label={progress} title={progress} />}</span>
    <span className="visually-hidden" role="status">{progress ?? ''}</span>
  </>
}

/** What a document waits for, as a chip in its header whose popover says it in full: nothing below the header moves. */
export function NoticeChip({ label, about, text, action }: { readonly label: string; readonly about: string; readonly text: string; readonly action?: { readonly label: string; readonly run: () => void } }) {
  const [open, setOpen] = useState(false)
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" triggerClassName="document-kept-chip" triggerTitle={text}
    popoverAriaLabel={about} autoFocusOnKeyboard
    triggerContent={<><Icon name="warning" /><span>{label}</span></>}>
    <div className="agent-suspend-pop-head"><Icon name="warning" className="state-chip-popover-icon" /><p className="agent-suspend-pop-summary">{text}</p></div>
    {action && <div className="agent-suspend-pop-actions"><button type="button" onClick={() => { setOpen(false); action.run() }}>{action.label}</button></div>}
  </StateChipPopover>
}
