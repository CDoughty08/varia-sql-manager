import { useEffect, useState, type RefObject } from 'react'
import InlineError from '../kit/InlineError'

export interface GridReadFailure {
  readonly message: string
  /** Set while Retry reads again: the message stays until there is something else to show. */
  readonly reading: boolean
  readonly retry?: () => void
}

/**
 * Why the grid of document `id` is empty, or null. `failure` is what the last read said while there are no rows,
 * `reading` a read that has shown none yet. While Retry reads again the message stays, so the button keeps the focus; once
 * rows take its place, the focus goes to their first field, unless `PaneKeyboard` has given it to the
 * control the pane marks `data-pane-focus` before that, as to the filter box in Package Variables.
 */
export function useGridReadFailure(section: RefObject<HTMLElement | null>, { id, failure, reading, retry }: {
  readonly id: string
  readonly failure: string
  readonly reading: boolean
  readonly retry?: () => void
}): GridReadFailure | null {
  const [retried, setRetried] = useState<{ readonly id: string; readonly message: string } | null>(null)
  const held = reading && retried?.id === id ? retried.message : ''
  useEffect(() => {
    if (!retried || reading) return
    setRetried(null)
    const root = section.current
    if (failure || retried.id !== id || !root) return
    // Only a focus that went with the button: one that is somewhere else by now stays there.
    const { activeElement, body } = root.ownerDocument
    if (activeElement && activeElement !== body) return
    const field = root.querySelector<HTMLElement>('tbody :is(input, select, button):not(:disabled)')
    ;(field ?? root.closest<HTMLElement>('[tabindex="-1"]'))?.focus()
  }, [section, failure, id, reading, retried])
  const message = held || (reading ? '' : failure)
  return message ? { message, reading, ...(retry ? { retry: () => { setRetried({ id, message }); retry() } } : {}) } : null
}

/** The row that takes the place of the grid's rows. */
export function GridReadFailureRow({ failure: { message, reading, retry }, loadingText, colSpan }: {
  readonly failure: GridReadFailure
  /** What an empty grid says while it is read the first time. */
  readonly loadingText: string
  readonly colSpan: number
}) {
  return <tr>
    <td colSpan={colSpan} className="ssis-grid-empty is-error">
      <InlineError message={message} actions={retry ? [{ label: 'Retry', run: retry, disabled: reading }] : []}>
        <p className="ssis-grid-rereading" role="status">{reading ? loadingText : ''}</p>
      </InlineError>
    </td>
  </tr>
}
