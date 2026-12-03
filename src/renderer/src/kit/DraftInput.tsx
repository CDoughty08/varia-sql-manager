import { useState, type InputHTMLAttributes } from 'react'
import { draftChange, draftText, type FieldDraft } from './draft-field'

interface Props<T> extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'type'> {
  readonly type: 'date' | 'time'
  readonly value: T
  readonly format: (value: T) => string
  /** The value a complete text stands for, or undefined while it is incomplete or out of range. */
  readonly parse: (text: string) => T | undefined
  readonly onCommit: (value: T) => void
}

/**
 * A native date or time input over a parsed value. It never writes into the element while the user types, so the element's own
 * segment typing works (3 then 0 gives 30), and a half-cleared field stays as typed until it is complete again (draft-field.ts).
 */
export default function DraftInput<T>({ value, format, parse, onCommit, ...rest }: Props<T>) {
  const [draft, setDraft] = useState<FieldDraft<T>>()
  return <input {...rest} value={draftText(draft, value, format)} onChange={event => {
    const next = draftChange(event.target.value, value, parse)
    setDraft(next.draft)
    if (next.commit !== undefined) onCommit(next.commit)
  }} />
}
