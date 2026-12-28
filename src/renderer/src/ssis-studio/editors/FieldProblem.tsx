import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import Icon from '../../Icon'

/** What is wrong with a field, inside its `.ssis-ed-checked-field`. It lies over what comes below, so nothing moves. */
export default function FieldProblem({ id, text }: { readonly id: string; readonly text: string }) {
  return <span id={id} className="ssis-inline-rename-error" role="alert">
    <Icon name="error" />
    <span>{text}</span>
  </span>
}

export const missingLoopCondition = 'Enter the condition that keeps the loop running.'

export interface RequiredExpression<T extends HTMLElement> {
  readonly problem: string | null
  readonly fieldRef: RefObject<T | null>
  readonly errorId: string
  /** Whether the missing expression keeps the editor from applying its changes. If so, its field gets the focus. */
  readonly refuse: () => boolean
}

/** An expression that must not be empty. It is asked for on Apply, not while the user has yet to type it. */
export function useRequiredExpression<T extends HTMLElement>(expression: string, required: boolean, message: string): RequiredExpression<T> {
  const fieldRef = useRef<T>(null)
  const errorId = useId()
  const [refused, setRefused] = useState(0)
  useLayoutEffect(() => { if (refused) fieldRef.current?.focus() }, [refused])
  const missing = required && !expression.trim()
  return {
    problem: missing && refused > 0 ? message : null,
    fieldRef,
    errorId,
    refuse: () => {
      if (missing) setRefused(count => count + 1)
      return missing
    }
  }
}
