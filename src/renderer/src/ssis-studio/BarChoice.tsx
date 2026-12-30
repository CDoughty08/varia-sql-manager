import type { ReactNode } from 'react'

export interface BarChoiceOption { readonly value: string; readonly label: string; /** The longest label it can get, when a count in it grows. */ readonly widest?: string }

/**
 * A row of choices (tabs or segments) that becomes a list where its toolbar has no room for all of them, so every choice
 * stays reachable and the chosen one readable. ToolbarOverflow makes the change, once no button is left to fold.
 */
export default function BarChoice({ label, value, options, onChange, children, priority }: {
  /** Keep this list readable before the other choices in a narrow bar. */
  readonly priority?: boolean
  readonly label: string
  readonly value: string
  readonly options: readonly BarChoiceOption[]
  readonly onChange: (value: string) => void
  /** The row, showing the same options. */
  readonly children: ReactNode
}) {
  // Not the width of the longest option as it is now: a count that changes would move and fold what is beside the list.
  const longest = Math.max(...options.map(option => Math.max(option.label.length, option.widest?.length ?? 0)))
  return <>
    <span className="ssis-bar-choice" data-overflow-choice="">{children}</span>
    <select className="ssis-bar-choice-list" data-priority={priority || undefined} style={{ width: `calc(${longest}ch + 34px)` }} aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </>
}
