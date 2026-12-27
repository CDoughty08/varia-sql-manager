// A short list of columns: each one can be taken away, and a field adds the next.
import { useRef, useState } from 'react'
import Icon from '../../../../../../src/renderer/src/Icon'
import Combo, { listOf } from './Combo'
import type { Item } from '../../description'

export default function ColumnPicker({ id, label, chosen, offered, aria, onChange }: { readonly id: string; readonly label: string; readonly chosen: readonly string[]; readonly offered: readonly Item[]; readonly aria: object; readonly onChange: (chosen: readonly string[]) => void }) {
  const [text, setText] = useState(''), root = useRef<HTMLDivElement>(null)
  const add = (name: string) => { setText(''); if (name.trim() && !chosen.includes(name.trim())) onChange([...chosen, name.trim()]) }
  return <div className="column-picker" ref={root}>
    {chosen.map(name => <button key={name} type="button" className="column-chosen" aria-label={`Remove ${name} from ${label}`} title="Remove" onClick={() => {
      onChange(chosen.filter(item => item !== name))
      // The button is gone in a moment, and the keyboard would start again at the top of the page.
      root.current?.querySelector<HTMLElement>('input')?.focus()
    }}>{name}<Icon name="close" /></button>)}
    <Combo id={id} value={text} draft={text !== ''} label={label} source={listOf(offered.filter(item => !chosen.includes(item.value)))} placeholder="Add a column" aria={aria} onType={setText} onPick={item => add(item.value)} onDone={how => { if (how === 'enter' || how === 'left') add(text) }} />
  </div>
}
