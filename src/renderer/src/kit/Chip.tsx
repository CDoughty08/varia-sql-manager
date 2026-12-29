import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type Ref, type RefObject } from 'react'
import type { IconId } from '../../../shared/icons'
import { observeResize } from '../core/windows'
import Icon from '../Icon'
import { formatCount } from '../results/status'

interface ChipProps {
  readonly label: string
  readonly pressed: boolean
  readonly onToggle: () => void
  /** How many rows the filter matches, drawn after the label and part of its name ("Blocked 3"). */
  readonly count?: number
  /** An icon shown before the label, such as `lock` for Blocked. */
  readonly icon?: IconId
  readonly disabled?: boolean
  readonly title?: string
}

/**
 * A filter toggle (`aria-pressed`): on, it is filled, outlined in the accent and checked, so the state is not color alone.
 * It is as wide off as on, so choosing one never moves the others: the check takes the icon's place, and a chip without an
 * icon (`data-plain`) keeps room for it.
 */
export function Chip({ label, pressed, onToggle, count, icon, disabled, title }: ChipProps) {
  return <button type="button" className="chip" data-plain={icon ? undefined : ''} aria-pressed={pressed} disabled={disabled} title={title} onClick={onToggle}>
    {pressed ? <Icon name="check" /> : icon && <Icon name={icon} />}
    <span>{label}</span>
    {count !== undefined && <span className="chip-count">{formatCount(count)}</span>}
  </button>
}

/** What a list is narrowed to by something other than the chips (a task chosen on a timeline), as a tag that takes it off: its
 *  only icon is the cross, since it is there only while it applies. */
export function ChipTag({ label, title, onRemove, disabled, buttonRef }: {
  readonly label: string; readonly title: string; readonly onRemove: () => void; readonly disabled?: boolean; readonly buttonRef?: Ref<HTMLButtonElement>
}) {
  return <button ref={buttonRef} type="button" className="chip chip-tag" disabled={disabled} title={title} onClick={onRemove}><span>{label}</span><Icon name="close" /></button>
}

/** A plain wheel moves a row that scrolls sideways, preventing page scroll only while the row can still move that way. */
export function scrollRow(event: WheelEvent): void {
  const row = event.currentTarget as HTMLElement | null
  if (!row || event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
  const max = row.scrollWidth - row.clientWidth
  if (max <= 0) return
  const before = row.scrollLeft
  if (event.deltaY > 0 ? before >= max - 0.5 : before <= 0) return
  row.scrollLeft = Math.max(0, Math.min(max, before + event.deltaY))
  if (row.scrollLeft !== before) event.preventDefault()
}

/** Attaches `scrollRow` with `passive: false` so `preventDefault()` stops vertical page scrolling while the row moves. */
export function useScrollRow(ref: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const row = ref.current
    if (!enabled || !row) return
    row.addEventListener('wheel', scrollRow, { passive: false })
    return () => row.removeEventListener('wheel', scrollRow)
  }, [ref, enabled])
}

/** A labelled row of chips; each chip is its own button and tab stop, as a row of toggle buttons is. `dense` chips fit a
 *  pane's toolbar: shorter than its other controls, on one line. A `scroll` row gives way in a narrow toolbar rather than
 *  wrapping it: it scrolls sideways (the wheel too), its last chip cut at the edge, and a focused chip scrolls into view. So
 *  does a pressed one when the row gets narrower, or something other than the row presses it: what filters the rows shows. */
export function ChipGroup({ label, dense, scroll, children }: { readonly label: string; readonly dense?: boolean; readonly scroll?: boolean; readonly children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null), pressed = useRef('')
  useScrollRow(row, !!scroll)
  const reveal = useCallback(() => {
    const group = row.current
    if (!group || group.scrollWidth <= group.clientWidth) return
    const view = group.getBoundingClientRect(), boxes = [...group.querySelectorAll('[aria-pressed="true"]')].map(chip => chip.getBoundingClientRect())
    if (!boxes.length || boxes.some(box => box.left >= view.left - 1 && box.right <= view.right + 1)) return
    const { left, right } = boxes[0]!
    group.scrollLeft += left < view.left || right - left > view.width ? left - view.left : right - view.right
  }, [])
  useLayoutEffect(() => {
    if (!scroll || !row.current) return
    const watching = observeResize([row.current], reveal)
    return () => watching.dispose()
  }, [scroll, reveal])
  // A chip pressed in the row itself is where the user is: the row stays still under the pointer.
  useLayoutEffect(() => {
    const group = row.current
    if (!scroll || !group) return
    const now = [...group.children].map(chip => chip.getAttribute('aria-pressed') === 'true' ? '1' : '0').join('')
    if (now === pressed.current) return
    pressed.current = now
    if (!group.contains(group.ownerDocument.activeElement)) reveal()
  })
  return <div ref={row} className={'chip-group' + (dense ? ' dense' : '') + (scroll ? ' scroll' : '')} role="group" aria-label={label}>{children}</div>
}
