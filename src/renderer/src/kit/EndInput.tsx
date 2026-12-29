import { useLayoutEffect, useRef, type InputHTMLAttributes } from 'react'
import { observeResize } from '../core/windows'

const showEnd = (input: HTMLInputElement) => { if (input.ownerDocument.activeElement !== input) input.scrollLeft = input.scrollWidth }

/** A default name with its own direction kept, whatever the field's: styles.css cuts it at its start, as the field shows its end. */
const isolated = (name: string) => `\u2066${name}\u2069`
/**
 * A text field for a path or a file's name. While it is not being edited it shows its value's end, which tells one file from
 * another where the field is too narrow for all of it; the caller's `title` holds the whole.
 */
export default function EndInput({ className, placeholder, onBlur, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => { if (input.current) showEnd(input.current) }, [props.value])
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    const watch = observeResize(field, () => showEnd(field))
    return () => watch.dispose()
  }, [])
  return <input {...props} ref={input} placeholder={placeholder && isolated(placeholder)} className={className ? `end-input ${className}` : 'end-input'} onBlur={event => { showEnd(event.currentTarget); onBlur?.(event) }} />
}
