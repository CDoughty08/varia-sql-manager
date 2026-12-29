import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import FieldProblem from './FieldProblem'

/** Why the package would not take a name, in words for the user; null when it would. */
export type SsisNameProblem = (name: string) => string | null

export interface ObjectNameCheck {
  readonly problem: string | null
  /** How often it kept the editor from applying its changes. */
  readonly refused: number
  readonly inputRef: RefObject<HTMLInputElement | null>
  /** Whether the name keeps the editor from applying its changes. If so, the name field gets the focus. */
  readonly refuse: () => boolean
}

/** `showField` brings the tab with the name field to the front. */
export function useObjectNameCheck(name: string, nameProblem?: SsisNameProblem, showField?: () => void): ObjectNameCheck {
  const inputRef = useRef<HTMLInputElement>(null)
  const [refused, setRefused] = useState(0)
  useLayoutEffect(() => { if (refused) inputRef.current?.focus() }, [refused])
  return {
    problem: nameProblem?.(name) ?? null,
    refused,
    inputRef,
    refuse: () => {
      if (!nameProblem?.(name)) return false
      showField?.()
      setRefused(count => count + 1)
      return true
    }
  }
}

/** The name of a task, container or component. The message about it lies over the gap to the next row, so nothing moves. */
export default function ObjectNameField({ label, ariaLabel, value, check, onChange }: {
  readonly label: string
  readonly ariaLabel: string
  readonly value: string
  readonly check: ObjectNameCheck
  readonly onChange: (value: string) => void
}) {
  const errorId = useId()
  return <label className="ssis-ed-field ssis-ed-checked-field ssis-ed-name-field">
    <span className="ssis-ed-label">{label}</span>
    <input
      ref={check.inputRef}
      type="text"
      className="ui-field"
      aria-label={ariaLabel}
      aria-invalid={check.problem ? true : undefined}
      aria-describedby={check.problem ? errorId : undefined}
      maxLength={260}
      value={value}
      onChange={event => onChange(event.target.value)}
    />
    {check.problem && <FieldProblem id={errorId} text={check.problem} refused={check.refused} />}
  </label>
}
