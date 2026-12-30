import { useRef, useState, type AriaAttributes, type KeyboardEvent } from 'react'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import { useScrollRow } from './Chip'

export interface Segment {
  readonly value: string
  readonly label: string
  /** Reserve room for a changing label, such as a count, without changing its spoken name. */
  readonly widest?: string
  /** The spoken name, where the label is an abbreviation. */
  readonly name?: string
  readonly title?: string
  /** Drawn in place of the label where the surface's own style rules ask for it (`.segmented-text`), as in a bar too narrow for words. */
  readonly narrowIcon?: IconId
  /** This value cannot be chosen now; the arrow keys pass over it. */
  readonly disabled?: boolean
}
/** Enums with this many values or fewer show as a segmented control; longer ones keep a list (Calm Pro's rule). */
export const segmentedMaximum = 4

/**
 * A segmented control's keys, as a radio group's: Right and Down move to the next value, Left and Up to the previous,
 * both wrapping, and Home and End go to the first and last. The index the key moves to; undefined for any other key.
 */
export function segmentKey(key: string, count: number, index: number): number | undefined {
  if (count <= 0) return undefined
  const from = index < 0 ? 0 : index
  switch (key) {
    case 'ArrowRight': case 'ArrowDown': return index < 0 ? 0 : (from + 1) % count
    case 'ArrowLeft': case 'ArrowUp': return index < 0 ? count - 1 : (from - 1 + count) % count
    case 'Home': return 0
    case 'End': return count - 1
    default: return undefined
  }
}

interface Props extends Pick<AriaAttributes, 'aria-describedby' | 'aria-invalid' | 'aria-errormessage'> {
  readonly id: string
  /** The element that names the group (the field's label). */
  readonly labelledBy?: string
  /** The group's name where no visible label names it. */
  readonly label?: string
  readonly segments: readonly Segment[]
  readonly value: string
  /** `keyboard` says the choice came from a key, for a surface that closes and returns focus. */
  readonly onChange: (value: string, keyboard: boolean) => void
  readonly onFocus?: () => void
  readonly dataSetting?: string
  readonly disabled?: boolean
  /** The arrow keys only move focus, and Enter, Space or a click chooses: for a choice that writes a project's files, goes back to a server or rebuilds a graph. */
  readonly manual?: boolean
  /** A choice is being applied: dimmed and unchangeable as when disabled, but focus stays where it is. */
  readonly busy?: boolean
  /** Marks a value that differs from what was read (`data-changed`). */
  readonly changed?: boolean
  /** In a narrow toolbar, scrolls sideways (the wheel too) instead of cutting its segments; a focused segment scrolls into view. */
  readonly scroll?: boolean
}

/**
 * A short enum as one row of segments (a radio group): one tab stop, on the chosen value, and the arrow keys choose as
 * they move, as radio buttons do. The chosen segment is filled, outlined and bold, so the choice is not colour alone; each
 * keeps the room its bold label takes (`data-label`), so choosing one moves nothing beside it. A value no segment has (one
 * SQL Server reports that the list does not offer) leaves none chosen. With `manual` the tab stop follows focus until it
 * leaves the group, then returns to the chosen value.
 */
export default function Segmented({ id, labelledBy, label, segments, value, onChange, onFocus, dataSetting, disabled, manual, busy, changed, scroll, ...aria }: Props) {
  const group = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState<number>()
  const chosen = segments.findIndex(segment => segment.value === value)
  const open = (index: number) => index >= 0 && index < segments.length && !segments[index].disabled
  const stop = manual && focused !== undefined && open(focused) ? focused : open(chosen) ? chosen : Math.max(0, segments.findIndex(segment => !segment.disabled))
  const choose = (next: string, keyboard: boolean) => { if (next !== value && !busy) onChange(next, keyboard) }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const count = segments.length, step = ['ArrowLeft', 'ArrowUp', 'End'].includes(event.key) ? count - 1 : 1
    let next = segmentKey(event.key, count, manual ? stop : chosen)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    for (let passed = 1; passed < count && !open(next); passed++) next = (next + step) % count
    if (!open(next) || busy && !manual) return
    if (!manual) choose(segments[next].value, true)
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus()
  }
  useScrollRow(group, !!scroll)
  return <div ref={group} id={id} className={scroll ? 'segmented scroll' : 'segmented'} role="radiogroup" aria-labelledby={labelledBy} aria-label={label} aria-disabled={disabled || busy || undefined} data-changed={changed || undefined} {...aria} onFocusCapture={onFocus}
    onBlur={manual ? event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(undefined) } : undefined} onKeyDown={keyDown}>
    {segments.map((segment, index) => <button key={segment.value} type="button" role="radio" className="segmented-option" data-value={segment.value}
      data-label={segment.widest && segment.widest.length >= segment.label.length ? segment.widest : segment.label} aria-label={segment.name} title={segment.title} aria-checked={index === chosen} disabled={disabled || segment.disabled} aria-disabled={busy || undefined}
      {...index === 0 && dataSetting ? { 'data-setting': dataSetting } : {}}
      tabIndex={index === stop ? 0 : -1} onFocus={manual ? () => setFocused(index) : undefined} onClick={event => choose(segment.value, event.detail === 0)}>{segment.narrowIcon ? <><Icon name={segment.narrowIcon} /><span className="segmented-text">{segment.label}</span></> : segment.label}</button>)}
  </div>
}
