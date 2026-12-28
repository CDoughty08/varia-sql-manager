import { useId, useState } from 'react'
import Icon from '../../Icon'
import type { SsisScriptVariableOption } from './SsisEditorModal'
import { isKnownVariable } from './variable-options'

/** The names a VariableNameField suggests: one list for all rows of a table. */
export function VariableNameList({ id, options = [], writable = false }: { readonly id: string; readonly options?: readonly SsisScriptVariableOption[]; readonly writable?: boolean }) {
  return <datalist id={id}>
    {options.filter(option => !writable || !option.readOnly).map(option => <option key={option.name} value={option.name} label={option.dataType} />)}
  </datalist>
}

/** Names a variable of the package. Any text is accepted, since the variable may be added later, but one the package does not have is marked. */
export default function VariableNameField({ label, value, listId, options, disabled, onChange }: {
  readonly label: string
  readonly value: string
  readonly listId: string
  /** Absent until the variables of the package have been read. */
  readonly options?: readonly SsisScriptVariableOption[]
  readonly disabled?: boolean
  readonly onChange: (value: string) => void
}) {
  const noteId = useId()
  const [editing, setEditing] = useState(false)
  // A new row is empty, which is no mistake before its field has been left.
  const [left, setLeft] = useState(false)
  const problem = editing || !options ? ''
    : !value.trim() ? (left ? 'Choose a variable.' : '')
      : isKnownVariable(value, options) ? '' : `The package has no variable named ${value.trim()}.`
  return <div className="ssis-ed-var-field" title={problem || undefined} data-problem={problem ? '' : undefined}>
    <input
      type="text"
      className="ui-field ssis-ed-mono"
      aria-label={label}
      aria-describedby={problem ? noteId : undefined}
      list={listId}
      placeholder="Choose a variable"
      autoComplete="off"
      spellCheck={false}
      disabled={disabled}
      value={value}
      onFocus={() => setEditing(true)}
      onBlur={() => { setEditing(false); setLeft(true) }}
      onChange={event => onChange(event.target.value)}
    />
    {problem && <Icon name="warning" />}
    {problem && <span id={noteId} className="visually-hidden">{problem}</span>}
  </div>
}
