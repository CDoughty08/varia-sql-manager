import { useState } from 'react'
import Icon from '../Icon'
import StateChipPopover from './StateChipPopover'

/**
 * What a viewer has to say about the file it shows ("1 Notice"): a chip in the viewer's toolbar with the sentences in its popover.
 * It belongs in the toolbar's `end`, where a narrow pane cannot scroll it out of sight.
 */
export default function NoticesChip({ notices, about, warning = false, foldWord }: {
  readonly notices: readonly string[]
  /** Whose notices they are, for the accessible names ("Plan"). */
  readonly about: string
  /** Something is missing from the view, not only a remark about it. */
  readonly warning?: boolean
  /** In a toolbar with ToolbarOverflow: the step at which the word gives way, so that no button folds for it. */
  readonly foldWord?: 1 | 2 | 3 | 4
}) {
  const [open, setOpen] = useState(false)
  const noun = notices.length === 1 ? 'Notice' : 'Notices'
  return <StateChipPopover open={open} onOpenChange={setOpen} tone={warning ? 'warning' : 'info'} placement="below"
    triggerClassName="notices-chip" triggerAriaLabel={`${notices.length} ${about} ${noun}${warning ? ', warning' : ''}`} triggerTitle={`Show ${about.toLowerCase()} ${noun.toLowerCase()}`}
    triggerContent={<><Icon name={warning ? 'warning' : 'info'} /><span>{notices.length}<span className="notices-chip-word" data-overflow-label={foldWord}> {noun}</span></span></>}
    popoverAriaLabel={`${about} notices`}>
    <ul className="notices-chip-list">{notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul>
  </StateChipPopover>
}
