import type { MouseEvent } from 'react'
import { commandDescriptor } from '../../../shared/commands/catalog'
import { displayText } from '../../../shared/explorer/refs.ts'
import Icon from '../Icon'

const stop = (event: MouseEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

/** Inline unpin action on rows inside Pinned (keeps the tree's single ARIA tab stop). */
export function PinnedItemActions({ rowId, label, onUnpin }: {
  readonly rowId: number
  readonly label: string
  readonly onUnpin?: (rowId: number) => void
}) {
  if (!onUnpin) return null
  const shown = displayText(label)
  return <span className="oe-actions oe-pin-actions">
    <button type="button" tabIndex={-1} className="oe-pin-button"
      aria-label={`Unpin ${shown}`}
      title={commandDescriptor('explorer.unpinObject').title}
      onMouseDown={event => event.preventDefault()}
      onDoubleClick={stop}
      onClick={event => { event.stopPropagation(); onUnpin(rowId) }}>
      <Icon name="pinned" />
    </button>
  </span>
}

/** Compact count & folder chrome rendered on Connection Folder group headers in Object Explorer. */
export function ConnectionFolderBadge({ count, live }: { readonly count: number; readonly live: number }) {
  const title = !count ? 'No connections' : live === count
    ? `${count} connection${count === 1 ? '' : 's'} connected`
    : `${live} of ${count} connection${count === 1 ? '' : 's'} connected`
  return <span className="oe-folder-count" title={title} aria-hidden="true">
    {count > 0 ? `${live}/${count}` : '0'}
  </span>
}
