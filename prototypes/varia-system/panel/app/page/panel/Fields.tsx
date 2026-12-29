// A list of columns: name, type and, for some types, how the values are written. One stop for Tab, and the arrow keys
// move between its cells.
import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Field, Setting } from '../../description'
import Combo, { listOf, Moves } from './Combo'
import { fieldErrors, typeOf } from './model'

const parts = [['name', 'Name'], ['type', 'Type'], ['format', 'Looks like']] as const
type Part = typeof parts[number][0]

export default function Fields({ id, label, setting, fields, aria, onChange }: { readonly id: string; readonly label: string; readonly setting: Setting; readonly fields: readonly Field[]; readonly aria: object; readonly onChange: (fields: readonly Field[]) => void }) {
  const [at, setAt] = useState({ row: 0, part: 0 }), [editing, setEditing] = useState<{ readonly row: number; readonly part: Part; readonly text: string }>(), [added, setAdded] = useState('')
  const grid = useRef<HTMLDivElement>(null), add = useRef<HTMLInputElement>(null), back = useRef(false), moves = useContext(Moves)
  const row = Math.min(at.row, Math.max(0, fields.length - 1)), errors = fieldErrors(setting, fields)
  const cell = (toRow: number, toPart: number) => grid.current?.querySelector<HTMLElement>(`[data-cell="${toRow} ${toPart}"]`)
  useEffect(() => { if (back.current && !editing) { back.current = false; (cell(row, at.part) ?? add.current)?.focus() } }, [editing, row, at.part, fields.length])
  // The open cell holds the text from before. Leaving it would write that again.
  useLayoutEffect(() => { if (editing) { back.current = true; setEditing(undefined) } }, [moves]) // eslint-disable-line

  const exampleOf = (field: Field) => typeOf(setting, field.type)?.format
  /** Another type keeps the way of writing only if it has one too. */
  const put = (index: number, part: Part, text: string) => {
    const next = { ...fields[index], [part]: text.trim() }
    if (part === 'name' && !next.name || next[part] === (fields[index][part] ?? '')) return
    onChange(fields.map((field, place) => place === index ? { name: next.name, type: next.type, ...exampleOf(next) && next.format ? { format: next.format } : {} } : field))
  }
  const start = (index: number, part: number) => { if (parts[part][0] !== 'format' || exampleOf(fields[index])) setEditing({ row: index, part: parts[part][0], text: fields[index][parts[part][0]] ?? '' }) }
  const keyDown = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return
    const to = { ArrowDown: [row + 1, at.part], ArrowUp: [row - 1, at.part], ArrowRight: [row, at.part + 1], ArrowLeft: [row, at.part - 1], PageDown: [row + 10, at.part], PageUp: [row - 10, at.part], Home: [0, at.part], End: [fields.length - 1, at.part] }[event.key]
    if (to) { event.preventDefault(); cell(Math.max(0, Math.min(to[0], fields.length - 1)), Math.max(0, Math.min(to[1], parts.length - 1)))?.focus() }
    else if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); start(row, at.part) }
    else if (event.key === 'Delete') { event.preventDefault(); back.current = true; onChange(fields.filter((_, index) => index !== row)) }
  }
  const done = (keep: boolean, stay: boolean) => { if (editing && keep) put(editing.row, editing.part, editing.text); back.current = stay; setEditing(undefined) }
  const addOne = () => {
    const name = added.trim()
    if (!name || fields.some(field => field.name.toLowerCase() === name.toLowerCase())) return
    setAdded('')
    onChange([...fields, { name, type: setting.types![0].name }])
  }

  return <div className="mapper" id={id}>
    {fields.length > 0 && <div ref={grid} className="mapper-grid field-grid" role="grid" aria-label={label} aria-rowcount={fields.length + 1} {...aria}>
      <div role="row" className="mapper-head">{parts.map(([part, name]) => <span key={part} role="columnheader">{name}</span>)}</div>
      {fields.map((field, index) => <div role="row" key={index} data-error={errors[index] ? '' : undefined}>
        {parts.map(([part, name], place) => editing?.row === index && editing.part === part ? <span key={part} role="gridcell" className="mapper-cell">
          {part === 'type' ? <Combo id={`${id}-edit`} inCell draft={editing.text !== field.type} named label={`Type of ${field.name}`} value={editing.text} onType={text => setEditing({ ...editing, text })} source={listOf(setting.types!.map(type => ({ value: type.name })))}
            onPick={item => put(index, 'type', item.value)} onDone={how => done(how === 'enter' || how === 'left', how !== 'left')} />
            : <input className="property-input" autoFocus onFocus={event => event.target.select()} data-draft={editing.text !== (field[part] ?? '') || undefined} aria-label={`${name} of ${field.name}`} placeholder={part === 'format' ? exampleOf(field) : undefined} spellCheck={false} maxLength={400} value={editing.text}
              onChange={event => setEditing({ ...editing, text: event.target.value })} onBlur={() => done(true, false)}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); done(event.key === 'Enter', true) } }} />}
        </span> : <span key={part} role="gridcell" className="mapper-cell" tabIndex={index === row && place === at.part ? 0 : -1} data-cell={`${index} ${place}`} aria-invalid={errors[index] && place === 0 ? true : undefined}
          aria-label={[`${name} of ${field.name}: ${field[part] ?? (exampleOf(field) ? 'empty' : 'not used')}`, place === 0 && errors[index]].filter(Boolean).join(', ')}
          onFocus={() => setAt({ row: index, part: place })} onKeyDown={keyDown} onClick={() => { setAt({ row: index, part: place }); start(index, place) }}>
          {field[part]}{place === 0 && errors[index] && <span className="mapper-error"><Icon name="error" />{errors[index]}</span>}
        </span>)}
      </div>)}
    </div>}
    <div className="mapper-add">
      <input ref={add} className="property-input" data-draft={added ? true : undefined} type="text" aria-label={`Name of a new column in ${label}`} placeholder="Name of a new column" maxLength={400} value={added} onChange={event => setAdded(event.target.value)} onBlur={addOne} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addOne() } }} />
      <button type="button" aria-label={`Add the column to ${label}`} onClick={addOne}><Icon name="add" />Add</button>
    </div>
  </div>
}
