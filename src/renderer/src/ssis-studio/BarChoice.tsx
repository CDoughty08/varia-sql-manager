import type { ReactNode } from 'react'

export interface BarChoiceOption { readonly value: string; readonly label: string }

/**
 * A row of choices (tabs or segments) that becomes a list where its toolbar has no room for all of them, so every choice
 * stays reachable and the chosen one readable. ToolbarOverflow makes the change, once no button is left to fold.
 */
export default function BarChoice({ label, value, options, onChange, children }: {
  readonly label: string
  readonly value: string
  readonly options: readonly BarChoiceOption[]
  readonly onChange: (value: string) => void
  /** The row, showing the same options. */
  readonly children: ReactNode
}) {
  return <>
    <span className="ssis-bar-choice" data-overflow-choice="">{children}</span>
    <select className="ssis-bar-choice-list" aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </>
}
