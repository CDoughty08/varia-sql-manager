import { useState } from 'react'
import Icon from '../Icon'
import StateChipPopover from './StateChipPopover'

/** What a viewer has to say about the file it shows ("1 Notice"): a chip in the viewer's toolbar with the sentences in its popover. */
export default function NoticesChip({ notices, about }: {
  readonly notices: readonly string[]
  /** Whose notices they are, for the accessible names ("Plan"). */
  readonly about: string
}) {
  const [open, setOpen] = useState(false)
  const noun = notices.length === 1 ? 'Notice' : 'Notices'
  return <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below"
    triggerClassName="notices-chip" triggerAriaLabel={`${notices.length} ${about} ${noun}`} triggerTitle={`Show ${about.toLowerCase()} ${noun.toLowerCase()}`}
    triggerContent={<><Icon name="warning" /><span>{notices.length}<span className="notices-chip-word"> {noun}</span></span></>}
    popoverAriaLabel={`${about} notices`}>
    <ul className="notices-chip-list">{notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul>
  </StateChipPopover>
}
