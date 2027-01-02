import { useRef, useState, type FocusEventHandler, type KeyboardEvent, type PointerEventHandler, type ReactNode } from 'react'
import { segmentKey } from './Segmented'

export interface RadioCard<T extends string> {
  readonly value: T
  readonly className: string
  readonly content: ReactNode
}
interface Props<T extends string> {
  readonly id?: string
  /** The group's accessible name. */
  readonly label: string
  /** The group's class, which lays the cards out. */
  readonly className: string
  readonly cards: readonly RadioCard<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly disabled?: boolean
  /** The arrow keys only move focus, and Enter, Space or a click chooses: for a choice that replaces other values too. */
  readonly manual?: boolean
  readonly onFocus?: FocusEventHandler<HTMLDivElement>
  readonly onPointerEnter?: PointerEventHandler<HTMLDivElement>
  readonly onPointerLeave?: PointerEventHandler<HTMLDivElement>
}

/**
 * A choice of one among cards that show more than a label (a preview, a description), with a `Segmented`'s keys: one tab
 * stop, on the chosen card, and the arrow keys, Home and End choose as they move. Only for choices that stay a draft
 * until something saves them. With `manual` the tab stop follows focus until it leaves the group, then returns to the
 * chosen card.
 */
export default function RadioCards<T extends string>({ label, className, cards, value, onChange, disabled, manual, ...events }: Props<T>) {
  const group = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState<number>()
  const chosen = cards.findIndex(card => card.value === value)
  const stop = manual && focused !== undefined && focused < cards.length ? focused : Math.max(0, chosen)
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const next = segmentKey(event.key, cards.length, manual ? stop : chosen)
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    if (!manual && next !== chosen) onChange(cards[next].value)
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus()
  }
  return <div ref={group} className={className} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} onKeyDown={keyDown} {...events}
    onBlur={manual ? event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(undefined) } : undefined}>
    {cards.map((card, index) => <button key={card.value} type="button" role="radio" className={card.className} data-value={card.value} aria-checked={index === chosen} disabled={disabled}
      tabIndex={index === stop ? 0 : -1} onFocus={manual ? () => setFocused(index) : undefined} onClick={() => { if (index !== chosen) onChange(card.value) }}>{card.content}</button>)}
  </div>
}
