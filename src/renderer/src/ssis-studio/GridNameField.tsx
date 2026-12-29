import { useId, useLayoutEffect, useRef, useState } from 'react'
import { watchCovered } from '../core/windows'
import Icon from '../Icon'

/**
 * The name of a variable or parameter in its grid. What is wrong with it stands at the field while that has the focus, as in the
 * task editors, and is its tooltip otherwise. The message is in the top layer: inside the grid, which can be two rows high, it
 * would be cut off or make the grid scroll.
 */
export default function GridNameField({ label, value, problem, onChange }: {
  readonly label: string
  readonly value: string
  readonly problem: string | null
  readonly onChange: (value: string) => void
}) {
  const problemId = useId()
  const messageRef = useRef<HTMLSpanElement>(null)
  const [editing, setEditing] = useState(false)
  const told = editing && problem !== null
  useLayoutEffect(() => {
    const message = messageRef.current
    if (!told || !message) return
    message.showPopover?.()
    const covered = watchCovered(message, () => setEditing(false))
    return () => covered.dispose()
  }, [told])
  return <div className="ssis-grid-name-field">
    <input
      type="text"
      className="ui-field ssis-grid-input"
      data-row-field="name"
      aria-label={label}
      aria-invalid={problem ? true : undefined}
      aria-describedby={told ? problemId : undefined}
      title={told ? undefined : problem ?? undefined}
      value={value}
      onFocus={() => setEditing(true)}
      onBlur={() => setEditing(false)}
      onChange={event => onChange(event.target.value)}
    />
    {told && <span ref={messageRef} id={problemId} popover="manual" className="ssis-inline-rename-error" role="alert">
      <Icon name="error" />
      <span>{problem}</span>
    </span>}
  </div>
}
