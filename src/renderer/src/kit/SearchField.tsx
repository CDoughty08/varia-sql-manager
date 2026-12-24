import type { InputHTMLAttributes, KeyboardEvent, MouseEvent, ReactNode, Ref } from 'react'
import Icon from '../Icon'

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'className' | 'children' | 'aria-label'> {
  /** The accessible name, which also says what is searched. */
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  /** The clear button's name, where the page has another button called Clear search. */
  readonly clearLabel?: string
  readonly inputRef?: Ref<HTMLInputElement>
  /** A class for the box's place and width only; its height, text and focus ring are the shared ones. */
  readonly className?: string
  /** Marks the box as the surface's search landmark. */
  readonly landmark?: boolean
  /** Options at the box's end, after the clear button. */
  readonly children?: ReactNode
}

/**
 * The one search or filter box: the magnifier inside, one focus ring around the whole box and one clear button while there
 * is text. Escape clears the text first; in an empty box it goes on to whatever holds the box, so the next Escape closes a
 * popover or dialog. A field's own `onKeyDown` runs first and keeps a key by preventing its default.
 */
export default function SearchField({ label, value, onChange, clearLabel = 'Clear search', inputRef, className, landmark, children, onKeyDown, disabled, ...input }: Props) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented || event.key !== 'Escape' || !value || event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    onChange('')
  }
  const inputOf = (element: Element) => element.closest('.search-field')?.querySelector<HTMLInputElement>('input')
  // The magnifier and the box's edges belong to the field: pressing them types there.
  const press = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || disabled) return
    event.preventDefault()
    inputOf(event.currentTarget)?.focus()
  }
  return <div className={className ? `search-field ${className}` : 'search-field'} role={landmark ? 'search' : undefined} data-disabled={disabled || undefined} onMouseDown={press}>
    <Icon name="search" />
    <input {...input} ref={inputRef} type="search" className="ui-field" aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.target.value)} onKeyDown={keyDown} />
    {/* The press keeps the focus in the box, so a box that sends its text when it is left does not send it first. */}
    {value && !disabled && <button type="button" className="icon-button search-field-clear" tabIndex={-1} aria-label={clearLabel} title={`${clearLabel} (Escape)`} onMouseDown={event => event.preventDefault()}
      onClick={event => { inputOf(event.currentTarget)?.focus({ preventScroll: true }); onChange('') }}><Icon name="close" /></button>}
    {children}
  </div>
}
