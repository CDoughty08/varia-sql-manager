// The three choices at the end of a row: Fixed, Variable and C#.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Written } from '../../description'

const modes = [
  { mode: 'fixed', name: 'Fixed', what: 'You type or pick the value' },
  { mode: 'variable', name: 'Variable', what: 'A variable, a parameter or an earlier result' },
  { mode: 'code', name: 'C#', what: 'An expression, worked out before the step starts' }
] as const

export default function ModeButton({ label, mode, offered, onChange }: { readonly label: string; readonly mode: Written['mode']; readonly offered?: readonly Written['mode'][]; readonly onChange: (mode: Written['mode']) => void }) {
  const choices = offered ? modes.filter(item => offered.includes(item.mode)) : modes, [open, setOpen] = useState(false), button = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null)
  const anchor = `--mode${useId().replace(/\W/g, '')}`, name = modes.find(item => item.mode === mode)!.name
  const items = () => [...menu.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []]
  useLayoutEffect(() => { if (open) menu.current?.showPopover() }, [open])
  useEffect(() => { if (open) items()[choices.findIndex(item => item.mode === mode)]?.focus() }, [open]) // eslint-disable-line
  const close = () => { button.current?.focus(); setOpen(false) }
  return <span className="mode" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false) }}>
    <button ref={button} type="button" className={mode === 'fixed' ? 'mode-fixed' : 'mode-other'} aria-haspopup="menu" aria-expanded={open} aria-label={`${label}: ${name}`} title={name} style={{ anchorName: anchor } as object}
      onClick={() => setOpen(!open)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) } }}>{mode === 'fixed' ? <Icon name="symbol-constant" /> : name}</button>
    {open && <div ref={menu} className="mode-menu" popover="manual" role="menu" aria-label={`What ${label} is`} style={{ positionAnchor: anchor } as object} onKeyDown={event => {
      const all = items(), at = all.indexOf(document.activeElement as HTMLElement)
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key]
      if (to !== undefined) { event.preventDefault(); event.stopPropagation(); all.at(to % all.length)?.focus() }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
      if (event.key === 'Tab') { event.preventDefault(); close() }
    }}>
      {choices.map(item => <button key={item.mode} type="button" role="menuitemradio" aria-checked={item.mode === mode} tabIndex={-1} onClick={() => { close(); if (item.mode !== mode) onChange(item.mode) }}>
        <span className="mode-name">{item.name}</span><span className="mode-what">{item.what}</span>
      </button>)}
    </div>}
  </span>
}
