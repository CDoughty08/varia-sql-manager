import { useId, useLayoutEffect, useRef, useState } from 'react'
import Icon from '../../Icon'
import FieldProblem from './FieldProblem'
import type { SsisScriptVariableOption } from './SsisEditorModal'
import { isKnownVariable } from './variable-options'

/** The names a VariableNameField suggests: one list for all rows of a table. */
export function VariableNameList({ id, options = [], writable = false }: { readonly id: string; readonly options?: readonly SsisScriptVariableOption[]; readonly writable?: boolean }) {
  return <datalist id={id}>
    {options.filter(option => !writable || !option.readOnly).map(option => <option key={option.name} value={option.name} label={option.dataType} />)}
  </datalist>
}

export interface MappedVariables {
  /** A new row is empty, which is no mistake before its field has been left. */
  readonly add: (rowId: string) => void
  readonly fieldOf: (rowId: string) => { readonly fresh: boolean; readonly refused: number; readonly takesFocus: () => boolean; readonly onLeave: () => void }
  /** Whether a mapping without a variable keeps the editor from applying its changes. If so, the first one's field gets the focus. */
  readonly refuse: (rows: readonly { readonly id: string; readonly variableName: string }[]) => boolean
}

/** What a table of mappings knows about its variable fields. `showTable` brings its tab to the front. */
export function useMappedVariables(showTable: () => void): MappedVariables {
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())
  const [refused, setRefused] = useState<{ readonly rowId: string; readonly count: number }>()
  // Once for each refusal, not whenever the table is shown again.
  const focusRef = useRef<string>(undefined)
  return {
    add: rowId => setFresh(prev => new Set(prev).add(rowId)),
    fieldOf: rowId => ({
      fresh: fresh.has(rowId),
      refused: refused?.rowId === rowId ? refused.count : 0,
      takesFocus: () => {
        const takes = focusRef.current === rowId
        if (takes) focusRef.current = undefined
        return takes
      },
      onLeave: () => { if (fresh.has(rowId)) setFresh(prev => new Set([...prev].filter(id => id !== rowId))) }
    }),
    refuse: rows => {
      const empty = rows.find(row => !row.variableName.trim())
      if (!empty) return false
      showTable()
      setFresh(new Set())
      focusRef.current = empty.id
      setRefused(prev => ({ rowId: empty.id, count: (prev?.count ?? 0) + 1 }))
      return true
    }
  }
}

/** Names a variable of the package. Any text is accepted, since the variable may be added later, but one the package does not have is marked. */
export default function VariableNameField({ label, value, listId, options, disabled, fresh, refused, takesFocus, onLeave, onChange }: ReturnType<MappedVariables['fieldOf']> & {
  readonly label: string
  readonly value: string
  readonly listId: string
  /** Absent until the variables of the package have been read. */
  readonly options?: readonly SsisScriptVariableOption[]
  readonly disabled?: boolean
  readonly onChange: (value: string) => void
}) {
  const noteId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => {
    if (!refused || !takesFocus()) return
    inputRef.current?.focus()
    // The message lies below the field, which can be the last one in view.
    inputRef.current?.parentElement?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [refused])
  const missing = !value.trim(), asked = missing && refused > 0
  const problem = missing ? (asked || !(editing || fresh) ? 'Choose a variable, or remove this row.' : '')
    : editing || !options || isKnownVariable(value, options) ? '' : `The package has no variable named ${value.trim()}.`
  return <div className="ssis-ed-var-field" title={asked ? undefined : problem || undefined} data-problem={problem ? '' : undefined}>
    <input
      ref={inputRef}
      type="text"
      className="ui-field ssis-ed-mono"
      aria-label={label}
      aria-invalid={asked ? true : undefined}
      aria-describedby={problem ? noteId : undefined}
      list={listId}
      placeholder="Choose a variable"
      autoComplete="off"
      spellCheck={false}
      disabled={disabled}
      value={value}
      onFocus={() => setEditing(true)}
      onBlur={() => { setEditing(false); onLeave() }}
      onChange={event => onChange(event.target.value)}
    />
    {problem && !asked && <Icon name="warning" />}
    {asked ? <FieldProblem id={noteId} text={problem} /> : problem && <span id={noteId} className="visually-hidden">{problem}</span>}
  </div>
}
