// The column mapper: one row for each column that can be filled, and below them one for each incoming column that fills
// nothing. One stop for Tab, and the arrow keys move in it. Each cell looks and works like a list that opens.
import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Incoming, Mapping } from '../../description'
import Combo, { listOf, Moves } from './Combo'
import { spelled, unusedOf, type MappedColumn } from './model'

export interface AskState { readonly busy?: boolean; /** What a button says it did. */ readonly did?: string; readonly failed?: { readonly why: string; readonly message: string } }
interface Props {
  readonly id: string
  readonly label: string
  readonly rows: readonly MappedColumn[]
  readonly mapping: Mapping
  readonly incoming: readonly Incoming[]
  /** False while nobody has asked which columns there are. */
  readonly known: boolean
  /** What has to be filled in before the columns can be read. */
  readonly waitsFor?: string
  readonly state: AskState
  readonly aria: object
  readonly onChange: (mapping: Mapping) => void
  readonly onRefresh: () => void
}
const nothing = 'Leave empty', byName = 'Match by name', choose = 'Choose a column', goes = 'Choose where it goes'
/** Two rows can have one name, a column and an incoming one. */
const toKey = (row: MappedColumn) => `to ${row.name}`, inKey = (item: Incoming) => `in ${item.name}`

export default function Mapper({ id, label, rows, mapping, incoming, known, waitsFor, state, aria, onChange, onRefresh }: Props) {
  const [at, setAt] = useState(0), [editing, setEditing] = useState<{ readonly key: string; readonly text: string }>(), [extra, setExtra] = useState(''), grid = useRef<HTMLDivElement>(null), add = useRef<HTMLInputElement>(null)
  const unused = known ? unusedOf(rows, incoming) : [], count = rows.length + unused.length
  const moves = useContext(Moves), current = Math.min(at, Math.max(0, count - 1)), back = useRef(false)
  const cell = (index: number) => grid.current?.querySelector<HTMLElement>(`[data-row="${index}"]`)
  useEffect(() => { if (back.current && !editing) { back.current = false; (cell(current) ?? add.current)?.focus() } }, [editing, current, count])
  // The open cell holds the text from before. Leaving it would write that again.
  useLayoutEffect(() => { if (editing) { back.current = true; setEditing(undefined) } }, [moves]) // eslint-disable-line

  const set = (row: MappedColumn, from: string | undefined) => {
    const { [row.key]: _, ...rest } = mapping
    onChange(from === undefined ? rest : { ...rest, [row.name]: from })
  }
  /** Fills a column with an incoming one that had no place, and goes there. Any other text changes nothing. */
  const send = (name: string, from: string) => {
    const open = rows.filter(row => row.column && !row.closed), to = spelled(name, open.map(row => row.name)), row = open.find(item => item.name === to)
    if (row) { setAt(rows.indexOf(row)); set(row, from) }
  }
  const keyDown = (event: KeyboardEvent, row?: MappedColumn) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return
    const to = { ArrowDown: current + 1, ArrowUp: current - 1, PageDown: current + 10, PageUp: current - 10, Home: 0, End: count - 1 }[event.key]
    if (to !== undefined) { event.preventDefault(); const index = Math.max(0, Math.min(to, count - 1)); setAt(index); cell(index)?.focus() }
    else if (row?.closed) return
    else if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); setEditing({ key: row ? toKey(row) : inKey(unused[current - rows.length]), text: row?.from ?? '' }) }
    else if (event.key === 'Delete' && row) { event.preventDefault(); back.current = !row.column; set(row, row.column ? '' : undefined) }
  }
  const filled = rows.filter(row => row.from).length, wrong = rows.filter(row => row.error).length
  const says = (row: MappedColumn) => row.closed ?? (row.from ? row.byHand ? 'by hand' : 'by name' : row.column?.whenEmpty ? `gets ${row.column.whenEmpty}` : '')

  return <div className="mapper" id={id}>
    <div className="mapper-bar">
      <span className="mapper-sum">{known ? `${filled} of ${rows.length} columns are filled` : waitsFor ? `Pick ${waitsFor} to see the columns` : 'The columns have not been read yet'}
        {wrong > 0 && <span className="mapper-error"><Icon name="error" />{wrong} {wrong === 1 ? 'needs' : 'need'} a look</span>}
        {unused.length > 0 && <span className="mapper-unused"><Icon name="warning" />{unused.length} incoming not used</span>}
      </span>
      <button type="button" aria-label={`Refresh the columns of ${label}`} title="Read the columns again" aria-disabled={state.busy || !!waitsFor || undefined} onClick={() => { if (!state.busy && !waitsFor) onRefresh() }}><Icon name="refresh" spin={state.busy} />Refresh</button>
    </div>
    {rows.length > 0 && <div ref={grid} className="mapper-grid" role="grid" aria-label={label} aria-rowcount={count + (unused.length ? 2 : 1)} {...aria}>
      <div role="row" className="mapper-head"><span role="columnheader">Column</span><span role="columnheader">Type</span><span role="columnheader">Filled by</span></div>
      {rows.map((row, index) => <div role="row" key={row.name} data-error={row.error ? '' : undefined} data-closed={row.closed ? '' : undefined}>
        <span role="gridcell">{row.name}</span>
        <span role="gridcell" className="mapper-type">{row.column?.type}</span>
        {editing?.key === toKey(row) ? <span role="gridcell" className="mapper-cell">
          <Combo id={`${id}-edit`} inCell draft={editing.text !== row.from} named label={`Column that fills ${row.name}`} value={editing.text} onType={text => setEditing({ ...editing, text })}
            source={(text, after, signal) => listOf([...incoming.map(item => ({ value: item.name, detail: item.type })), ...row.column ? [{ value: byName }, { value: nothing }] : []])(text, after, signal)}
            onPick={item => set(row, item.value === byName && !incoming.some(column => column.name === byName) ? undefined : item.value === nothing && !incoming.some(column => column.name === nothing) ? '' : item.value)}
            onDone={how => { if ((how === 'enter' || how === 'left') && editing.text !== row.from) set(row, editing.text.trim()); back.current = how !== 'left'; setEditing(undefined) }} />
        </span> : <span role="gridcell" className="mapper-cell" tabIndex={index === current ? 0 : -1} data-row={index} aria-readonly={row.closed ? true : undefined} aria-invalid={row.error ? true : undefined}
          aria-haspopup={row.closed ? undefined : 'listbox'}
          aria-label={[`${row.name}: ${row.from ? `filled by ${row.from}` : 'empty'}`, says(row), row.error && `${row.error} ${choose}`].filter(Boolean).join(', ')}
          onFocus={() => setAt(index)} onKeyDown={event => keyDown(event, row)} onClick={() => { setAt(index); if (!row.closed) setEditing({ key: toKey(row), text: row.from }) }}>
          {!row.closed && <span className="mapper-box" data-empty={row.from ? undefined : ''}>{row.from || (row.error ? choose : 'Empty')}<Icon name="chevron-down" /></span>}
          <span className="mapper-how">{says(row)}</span>
          {row.error && <span className="mapper-error"><Icon name="error" />{row.error}</span>}
        </span>}
      </div>)}
      {unused.length > 0 && <div role="row" className="mapper-group"><span role="gridcell"><Icon name="warning" />Incoming columns that are not used</span></div>}
      {unused.map((item, place) => { const index = rows.length + place; return <div role="row" key={` ${item.name}`} data-unused="">
        <span role="gridcell">{item.name}</span>
        <span role="gridcell" className="mapper-type">{item.type}</span>
        {editing?.key === inKey(item) ? <span role="gridcell" className="mapper-cell">
          <Combo id={`${id}-edit`} inCell draft={editing.text !== ''} named label={`Column that ${item.name} fills`} value={editing.text} onType={text => setEditing({ ...editing, text })}
            source={listOf(rows.filter(row => row.column && !row.closed).sort((one, other) => Number(!!one.from) - Number(!!other.from)).map(row => ({ value: row.name, detail: row.from ? `now filled by ${row.from}` : 'empty' })))}
            onPick={to => send(to.value, item.name)} onDone={how => { if (how === 'enter' || how === 'left') send(editing.text.trim(), item.name); back.current = how !== 'left'; setEditing(undefined) }} />
        </span> : <span role="gridcell" className="mapper-cell" tabIndex={index === current ? 0 : -1} data-row={index} aria-haspopup="listbox"
          aria-label={`${item.name}: comes in and is not used. ${goes}`} onFocus={() => setAt(index)} onKeyDown={event => keyDown(event)} onClick={() => { setAt(index); setEditing({ key: inKey(item), text: '' }) }}>
          <span className="mapper-box" data-empty="">{goes}<Icon name="chevron-down" /></span>
        </span>}
      </div> })}
    </div>}
    {state.failed && (state.failed.why === 'gone' ? <p className="mapper-note" role="status">{state.failed.message}{known ? ' These are the columns as they were last read.' : ''}</p> : <InlineError message={state.failed.message} copy={false} />)}
    {!known && <div className="mapper-add">
      <input ref={add} className="property-input" data-draft={extra ? true : undefined} type="text" aria-label={`Name of a column for ${label}`} placeholder="Or type the name of a column" maxLength={400} value={extra} onChange={event => setExtra(event.target.value)} onBlur={addExtra} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addExtra() } }} />
      <button type="button" aria-label={`Add the column to ${label}`} onClick={addExtra}><Icon name="add" />Add</button>
    </div>}
  </div>

  function addExtra() {
    const name = extra.trim()
    if (!name || Object.hasOwn(mapping, name)) return
    setExtra('')
    onChange({ ...mapping, [name]: incoming.find(item => item.name.toLowerCase() === name.toLowerCase())?.name ?? '' })
  }
}
