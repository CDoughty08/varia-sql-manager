import { useState, type InputHTMLAttributes } from 'react'
import { draftChange, draftText, type FieldDraft } from './draft-field'

interface Props<T> extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'type'> {
  readonly type: 'date'
  readonly value: T
  readonly format: (value: T) => string
  /** The value a complete text stands for, or undefined while it is incomplete or out of range. */
  readonly parse: (text: string) => T | undefined
  readonly onCommit: (value: T) => void
}

/**
 * A native date input over a parsed value. It never writes into the element while the user types, so the element's own segment
 * typing works (a year typed digit by digit), and a half-cleared field stays as typed until it is complete again or left (draft-field.ts).
 */
export default function DraftInput<T>({ value, format, parse, onCommit, ...rest }: Props<T>) {
  const [draft, setDraft] = useState<FieldDraft<T>>()
  // Leaving a field whose text is not a value (a part cleared) draws the value it still holds, rather than a blank the save would
  // not send.
  return <input {...rest} value={draftText(draft, value, format)} onBlur={event => { if (draft && parse(draft.text) === undefined) setDraft(undefined); rest.onBlur?.(event) }} onChange={event => {
    const next = draftChange(event.target.value, value, parse)
    setDraft(next.draft)
    if (next.commit !== undefined) onCommit(next.commit)
  }} />
}
