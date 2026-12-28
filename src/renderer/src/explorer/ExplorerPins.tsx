import type { MouseEvent } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import Icon from '../Icon'

const stop = (event: MouseEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

/** Label formatting for the collapsible synthetic `★ Pinned (N)` folder under each connected server root. */
export function pinnedFolderLabel(count: number): string {
  return `★ Pinned (${count})`
}

/** Inline unpin action button rendered on pinned rows inside `★ Pinned (N)` (keeps the tree's single ARIA tab stop). */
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
      title="Unpin from Server Favorites"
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
