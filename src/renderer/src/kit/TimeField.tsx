import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { watchCovered } from '../core/windows'
import Icon from '../Icon'
import {
  edgePart, eraseDigit, partNames, partNumber, partRange, partText, pickerColumns, pickerPlace, pickerStep, parseTimeText, stepPart, timeFieldClock, timeParts,
  timeWords, typeDigit, typeMeridiem, type TimeClock, type TimePart, type TimeShape
} from './time-field'

interface Props {
  /** The time of day, in seconds since midnight. */
  readonly value: number
  readonly onChange: (value: number) => void
  /** The field's name (the group's accessible name). */
  readonly label: string
  /** Put on the hours part, so a `<label htmlFor>` elsewhere focuses the field. */
  readonly id?: string
  /** Whether it shows seconds (default true). */
  readonly seconds?: boolean
  readonly clock?: TimeClock
  readonly disabled?: boolean
  readonly className?: string
}

/**
 * Digits typed into the focused part, kept while the value is still the one they made (`base`); '' draws the part cleared.
 * `before` is the value before the first of them, which erasing them all puts back.
 */
interface Typing { readonly part: TimePart; readonly digits: string; readonly base: number; readonly before: number }

/**
 * A time of day as typed parts, Windows style: each part is a spin button that takes digits (3 then 0 is 30, then the caret moves
 * on), Up/Down, Home/End, Backspace, A/P and a pasted time, and the clock button (or Alt+Down) opens a picker of hour, minute,
 * second and AM/PM columns. Each part is a real input, so the workbench's keys treat it as text entry (contextkeys.ts).
 */
export default function TimeField({ value: given, onChange, label, id, seconds = true, clock = timeFieldClock, disabled, className }: Props) {
  const shape: TimeShape = { clock, seconds }
  // A field without seconds shows and sends whole minutes; the time it was given, seconds and all, is what it sends back when an
  // edit returns to that minute (Escape, Cancel, erasing the digits typed), so undoing an edit changes nothing.
  const minute = (time: number) => seconds ? time : time - time % 60
  const value = minute(given)
  const parts = timeParts(shape)
  const [active, setActive] = useState(0)
  const [typing, setTyping] = useState<Typing>()
  const [picker, setPicker] = useState<{ readonly saved: number; readonly column: number; readonly layer: HTMLElement }>()
  const inputs = useRef<(HTMLInputElement | null)[]>([])
  const root = useRef<HTMLSpanElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const current = typing && typing.base === value ? typing : undefined

  useEffect(() => { if (disabled) { setPicker(undefined); setTyping(undefined) } }, [disabled])

  const focusPart = (index: number) => {
    const at = Math.max(0, Math.min(parts.length - 1, index))
    setActive(at)
    const input = inputs.current[at]
    input?.focus({ preventScroll: true })
    input?.select()
  }
  // The last value the field itself sent: a value that differs came from outside (a reload, a preset).
  const sent = useRef(given)
  // The time given when this edit began (from outside, or when the focus last left the field): what an edit back to its minute
  // sends, so it puts back hidden seconds only within the edit that hid them.
  const exact = useRef(given)
  const change = (next: number, keep?: Typing) => {
    setTyping(keep && { ...keep, base: next })
    const send = next === minute(exact.current) ? exact.current : next
    sent.current = send
    if (send !== given) onChange(send)
  }

  const keyDown = (event: KeyboardEvent<HTMLInputElement>, index: number) => {
    const part = parts[index]!
    if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); toggle(index, false); return }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const digits = current?.part === part ? current.digits : undefined, before = current?.part === part ? current.before : value
    if (/^\d$/.test(event.key)) {
      event.preventDefault()
      // AM/PM takes A, P and the arrows, not digits.
      if (part === 'meridiem') return
      const typed = typeDigit(value, part, digits ?? '', event.key, clock)
      change(typed.value, typed.advance ? undefined : { part, digits: typed.digits, base: typed.value, before })
      if (typed.advance && index < parts.length - 1) focusPart(index + 1)
      return
    }
    const meridiem = event.key.length === 1 ? typeMeridiem(value, event.key, clock) : undefined
    if (meridiem !== undefined) { event.preventDefault(); change(meridiem); return }
    switch (event.key) {
      // A cleared part starts again from its first value going up and its last going down, as a native time input does.
      case 'ArrowUp': case 'ArrowDown': event.preventDefault(); change(digits === '' ? edgePart(value, part, event.key === 'ArrowDown', clock) : stepPart(value, part, event.key === 'ArrowUp' ? 1 : -1, clock)); return
      case 'Home': case 'End': event.preventDefault(); change(edgePart(value, part, event.key === 'End', clock)); return
      case 'ArrowLeft': event.preventDefault(); setTyping(undefined); focusPart(index - 1); return
      case 'ArrowRight': case ':': case '.': case ' ': event.preventDefault(); setTyping(undefined); focusPart(index + 1); return
      case 'Backspace': case 'Delete': {
        event.preventDefault()
        const erased = eraseDigit(value, part, digits, before, clock)
        change(erased.value, erased.digits === undefined ? undefined : { part, digits: erased.digits, base: erased.value, before: erased.digits ? before : erased.value })
        return
      }
      // With the picker open, Enter in a part keeps its time, as Set does, rather than pressing a dialog's OK; the focus stays.
      case 'Enter':
        if (picker) { event.preventDefault(); event.stopPropagation(); close(true, false) }
        return
      // Escape closes the picker first (putting its time back), then undoes digits being typed (the part's value before them,
      // as erasing them does); only then is it the dialog's.
      case 'Escape':
        if (picker) { event.preventDefault(); event.stopPropagation(); close(false, false) }
        else if (current) { event.preventDefault(); event.stopPropagation(); change(current.before) }
        return
    }
    // Any other character would edit the text: the parts take only the keys above.
    if (event.key.length === 1) event.preventDefault()
  }
  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault()
    const pasted = parseTimeText(event.clipboardData.getData('text/plain'))
    if (pasted !== undefined) change(shape.seconds ? pasted : pasted - pasted % 60)
  }
  const leave = (event: FocusEvent) => {
    const to = event.relatedTarget as Node | null
    if (to && (root.current?.contains(to) || popover.current?.contains(to))) return
    setTyping(undefined)
    if (picker) setPicker(undefined)
    // Leaving ends the edit: the time held now is the one later edits start from (and is in step, should the parent have
    // refused a value sent).
    sent.current = exact.current = given
  }

  // The picker: Set or Enter keeps the time it shows, Cancel or Escape puts back the time it opened on, a press elsewhere keeps it.
  const columns = pickerColumns(value, shape)
  // From a part, closing leaves the focus on that part; from the button, it goes back to the column's part.
  function toggle(index = active, refocus = true) {
    if (disabled) return
    if (picker) { close(true, refocus); return }
    // Drawn in the modal dialog's layer when there is one, else the document's body: a document pane's container query
    // (container-type) would otherwise hold a fixed popover to the pane. React still bubbles its events to the field.
    const field = root.current
    const layer = field?.closest<HTMLElement>('.modal-backdrop') ?? field?.ownerDocument.body
    if (!layer) return
    setTyping(undefined)
    setPicker({ saved: given, column: Math.min(index, columns.length - 1), layer })
  }
  // A time set from outside while the picker is open is the one Cancel puts back, so Escape never undoes it.
  useEffect(() => {
    if (given !== sent.current) { sent.current = exact.current = given; setPicker(state => state && state.saved !== given ? { ...state, saved: given } : state) }
  }, [given])
  function close(keep: boolean, refocus: boolean) {
    if (!picker) return
    if (!keep && given !== picker.saved) { sent.current = picker.saved; onChange(picker.saved) }
    setPicker(undefined)
    if (refocus) focusPart(Math.min(picker.column, parts.length - 1))
  }
  const focusColumn = (column: number) => {
    const at = Math.max(0, Math.min(columns.length - 1, column))
    setPicker(state => state && { ...state, column: at })
    popover.current?.querySelector<HTMLElement>(`[data-column="${at}"]`)?.focus({ preventScroll: true })
  }
  const columnKey = (event: KeyboardEvent<HTMLDivElement>, column: number) => {
    const step = ({ ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end' } as const)[event.key as 'ArrowUp']
    if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); close(true, true); return }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (step) { event.preventDefault(); const next = pickerStep(columns[column]!, step); if (next !== undefined) change(next); return }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); focusColumn(column + (event.key === 'ArrowLeft' ? -1 : 1)) }
  }
  const popoverKey = (event: KeyboardEvent<HTMLDivElement>) => {
    // The picker owns its keys: React would bubble them through the portal to the field's parents, and a dialog behind it
    // takes Enter as OK and Escape as Cancel.
    event.stopPropagation()
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(false, true) }
    else if (event.key === 'Tab') {
      // Tab stays in the picker (its column and buttons), as in a dialog: Set, Cancel or Escape leave it.
      event.preventDefault()
      event.stopPropagation()
      const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="listbox"][tabindex="0"], button')]
      const at = stops.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLElement)
      stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus({ preventScroll: true })
    }
    else if (event.key === 'Enter' && !(event.target as Element).closest('button')) { event.preventDefault(); close(true, true) }
  }

  // Placed under the field (over it when there is no room below), and kept there as the page scrolls or resizes; a press outside
  // the field and the picker, or the window losing the focus, closes it keeping the time.
  const [place, setPlace] = useState<{ readonly top: number; readonly left: number }>()
  const open = !!picker
  // The column last used, kept after the picker closes: the focus goes back to its part.
  const column = useRef(0)
  if (picker) column.current = picker.column
  const refocus = useRef(() => {})
  refocus.current = () => focusPart(Math.min(column.current, parts.length - 1))
  const pendingRelease = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => { pendingRelease.current?.() }, [])
  useLayoutEffect(() => {
    if (!open) { setPlace(undefined); return }
    pendingRelease.current?.()
    const field = root.current, card = popover.current
    if (!field || !card) return
    const doc = field.ownerDocument, view = doc.defaultView ?? window
    const placeCard = () => {
      const { top, left } = pickerPlace(field.getBoundingClientRect(), { width: card.offsetWidth, height: card.offsetHeight }, { width: view.innerWidth, height: view.innerHeight })
      setPlace(now => now && now.top === top && now.left === left ? now : { top, left })
    }
    placeCard()
    // Closing takes the focused column away: the focus goes back to the field's part unless the press gave it to something else
    // (checked once the press is over), so a dialog behind keeps its keys. Leaving the window puts it there for the return.
    // The press's own pointerup or pointercancel (a drag the browser took over) settles it, and unmount cleans it up.
    const clearRelease = () => {
      doc.removeEventListener('pointerup', back, true)
      doc.removeEventListener('pointercancel', back, true)
      if (pendingRelease.current === clearRelease) pendingRelease.current = undefined
    }
    const back = () => {
      clearRelease()
      const active = doc.activeElement
      if (!active || active === doc.body) refocus.current()
    }
    const press = (event: PointerEvent) => {
      const path = event.composedPath()
      if (path.includes(field) || path.includes(card)) return
      setPicker(undefined)
      pendingRelease.current?.()
      pendingRelease.current = clearRelease
      doc.addEventListener('pointerup', back, true)
      doc.addEventListener('pointercancel', back, true)
    }
    const blur = () => { setPicker(undefined); refocus.current() }
    doc.addEventListener('pointerdown', press, true)
    doc.addEventListener('scroll', placeCard, true)
    view.addEventListener('resize', placeCard)
    view.addEventListener('blur', blur)
    const covered = watchCovered(field, () => setPicker(undefined))
    return () => { doc.removeEventListener('pointerdown', press, true); doc.removeEventListener('scroll', placeCard, true); view.removeEventListener('resize', placeCard); view.removeEventListener('blur', blur); covered.dispose() }
  }, [open])
  // Focus goes to the column of the part the field was on once the picker is drawn.
  const opened = useRef(false)
  useLayoutEffect(() => {
    if (!picker || !place) { if (!picker) opened.current = false; return }
    if (!opened.current) { opened.current = true; focusColumn(picker.column) }
  }, [picker, place])
  // Each column keeps its selected option in the middle.
  useLayoutEffect(() => {
    if (!place) return
    popover.current?.querySelectorAll<HTMLElement>('[role="listbox"]').forEach(list => {
      const option = list.querySelector<HTMLElement>('[aria-selected="true"]')
      if (option) list.scrollTop = option.offsetTop - (list.clientHeight - option.offsetHeight) / 2
    })
  }, [place, value])

  // A press on the field's padding or separators would take the focus to nothing (closing the picker, and leaving a dialog
  // behind without its keys): it focuses the nearest part instead, or keeps the focus in the open picker.
  const pressField = (event: MouseEvent<HTMLSpanElement>) => {
    if (disabled || (event.target as Element).closest('input, button')) return
    event.preventDefault()
    if (picker) return
    const distance = (input: HTMLInputElement | null) => { if (!input) return Infinity; const box = input.getBoundingClientRect(); return Math.abs(event.clientX - (box.left + box.right) / 2) }
    const nearest = inputs.current.reduce((best, input, index) => distance(input) < distance(inputs.current[best] ?? null) ? index : best, 0)
    focusPart(nearest)
  }

  const ids = useId()
  return <span ref={root} className={`time-field${className ? ` ${className}` : ''}`} role="group" aria-label={label} aria-description={timeWords(value, shape)}
    data-disabled={disabled || undefined} onBlur={leave} onMouseDown={pressField}>
    {parts.map((part, index) => {
      const [low, high] = partRange(part, clock)
      const typed = current?.part === part ? current.digits : undefined
      const text = typed === undefined ? partText(value, part, clock) : typed === '' ? '--' : typed.padStart(2, '0')
      return <Fragment key={part}>
        {index > 0 && part !== 'meridiem' && <span className="time-field-separator" aria-hidden="true">:</span>}
        <input ref={element => { inputs.current[index] = element }} id={index === 0 ? id : undefined} className="time-field-part" data-part={part} type="text" role="spinbutton"
          inputMode={part === 'meridiem' ? 'text' : 'numeric'} aria-label={partNames[part]} aria-valuemin={low} aria-valuemax={high}
          aria-valuenow={typed === '' ? undefined : partNumber(value, part, clock)} aria-valuetext={typed === '' ? 'blank' : partText(value, part, clock)} value={text} size={2} maxLength={2}
          tabIndex={index === active ? 0 : -1} disabled={disabled} spellCheck={false} autoComplete="off" data-typing={typed !== undefined || undefined}
          onChange={() => {}} onKeyDown={event => keyDown(event, index)} onPaste={paste}
          onFocus={event => { setActive(index); if (current && current.part !== part) setTyping(undefined); event.currentTarget.select() }} onMouseUp={event => event.currentTarget.select()} />
      </Fragment>
    })}
    <button type="button" className="time-field-pick" tabIndex={-1} aria-label="Choose a time" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? `${ids}picker` : undefined} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => toggle()}>
      <Icon name="watch" />
    </button>
    {picker && createPortal(<div ref={popover} id={`${ids}picker`} className="time-picker" role="dialog" aria-label="Choose a time" onKeyDown={popoverKey}
      // A press on its headings, gaps or padding keeps the focus where it is, so the picker stays open (its columns take the
      // focus themselves on a click).
      onMouseDown={event => event.preventDefault()}
      style={place ? { top: `${place.top}px`, left: `${place.left}px` } : { visibility: 'hidden' }}>
      <div className="time-picker-columns">
        {columns.map((column, index) => {
          const selected = column.options.findIndex(option => option.selected)
          return <div key={column.part} className="time-picker-column">
            <span className="time-picker-heading" aria-hidden="true">{column.heading}</span>
            <div className="time-picker-list" role="listbox" aria-label={partNames[column.part]} tabIndex={index === picker.column ? 0 : -1} data-column={index}
              aria-activedescendant={selected >= 0 ? `${ids}${column.part}-${selected}` : undefined} onKeyDown={event => columnKey(event, index)}
              onFocus={() => setPicker(state => state && state.column !== index ? { ...state, column: index } : state)}>
              {column.options.map((option, place) => <div key={option.text} id={`${ids}${column.part}-${place}`} className="time-picker-option" role="option"
                aria-selected={option.selected} onMouseDown={event => event.preventDefault()}
                onClick={() => { change(option.value); focusColumn(index) }}>{option.text}</div>)}
            </div>
          </div>
        })}
      </div>
      <div className="time-picker-footer">
        <button type="button" className="primary" onClick={() => close(true, true)}>Set</button>
        <button type="button" onClick={() => close(false, true)}>Cancel</button>
      </div>
    </div>, picker.layer)}
  </span>
}
