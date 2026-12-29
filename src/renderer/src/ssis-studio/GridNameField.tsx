import { useId, useState } from 'react'
import FieldProblem from './editors/FieldProblem'

/** Room for a message of three lines. */
const messageHeight = 64

/** Whether the message has to lie over the row above: below the last row in view it would make the grid scroll. */
function liesAbove(input: HTMLElement): boolean {
  const view = input.closest('.ssis-grid-scroll')?.getBoundingClientRect(), field = input.getBoundingClientRect()
  if (!view) return false
  const below = view.bottom - field.bottom, above = field.top - view.top
  return below < messageHeight && above > below
}

/** The name of a variable or parameter in its grid. What is wrong with it stands at the field while that has the focus, as in the task editors, and is its tooltip otherwise. */
export default function GridNameField({ label, value, problem, onChange }: {
  readonly label: string
  readonly value: string
  readonly problem: string | null
  readonly onChange: (value: string) => void
}) {
  const problemId = useId()
  const [editing, setEditing] = useState(false)
  const [above, setAbove] = useState(false)
  const told = editing && problem !== null
  return <div className="ssis-grid-name-field" data-problem-above={above ? '' : undefined}>
    <input
      type="text"
      className="ui-field ssis-grid-input"
      data-row-field="name"
      aria-label={label}
      aria-invalid={problem ? true : undefined}
      aria-describedby={told ? problemId : undefined}
      title={told ? undefined : problem ?? undefined}
      value={value}
      onFocus={event => { setAbove(liesAbove(event.currentTarget)); setEditing(true) }}
      onBlur={() => setEditing(false)}
      onChange={event => { setAbove(liesAbove(event.currentTarget)); onChange(event.target.value) }}
    />
    {told && <FieldProblem id={problemId} text={problem} />}
  </div>
}
