// A text field with a list that searches. The list comes one page at a time from a source, which is asked only when the
// list opens or its text changes. The text can always be typed instead.
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Answer, Item, Page } from '../../description'

/** How often the panel has undone or redone a change. What is open for the old value closes then. */
export const Moves = createContext(0)

export type Source = (text: string, after: string | undefined, signal: AbortSignal) => Promise<Answer<Page>>

/** A list that is already here. */
export const listOf = (items: readonly Item[]): Source => text => {
  const wanted = text.toLowerCase()
  return Promise.resolve({ ok: true, result: { items: items.filter(item => item.value.toLowerCase().includes(wanted)) } })
}

interface Props {
  readonly id: string
  readonly value: string
  readonly source: Source
  /** The name of the list, and of the field if no label points at it. */
  readonly label: string
  readonly named?: boolean
  readonly placeholder?: string
  readonly aria?: object
  /** Opens at once and takes the focus, for a cell of a grid. */
  readonly inCell?: boolean
  /** The text is not a value yet, so Ctrl+Z belongs to the field and not to the panel. */
  readonly draft?: boolean
  readonly onType: (text: string) => void
  readonly onPick: (item: Item) => void
  /** The user is done: picked, pressed Enter, or left with a changed text. */
  readonly onDone?: (how: 'picked' | 'enter' | 'left' | 'escape') => void
}
type State = { readonly items: readonly Item[]; readonly next?: string | null; readonly loading: boolean; readonly missing?: string | null; readonly failed?: { readonly why: string; readonly message: string } }

export default function Combo({ id, value, source, label, named, placeholder, aria, inCell, draft, onType, onPick, onDone }: Props) {
  const [open, setOpen] = useState(false), [active, setActive] = useState(-1), [list, draw] = useState<State>({ items: [], loading: false })
  // Two events can come before the next drawing, so what they read is not what is drawn but what is true.
  const now = useRef(list), setList = (state: State) => { now.current = state; draw(state) }
  const moves = useContext(Moves), root = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), popup = useRef<HTMLDivElement>(null)
  const asked = useRef<{ text: string; stop: AbortController } | undefined>(undefined), changed = useRef(false), timer = useRef<number>(undefined)
  /** The row that a key asked for before its page was here. */
  const wanted = useRef<number>(undefined)
  const listId = useId(), anchor = `--combo${listId.replace(/\W/g, '')}`

  const load = async (text: string, after?: string) => {
    if (after === undefined) asked.current?.stop.abort()
    const stop = after === undefined || !asked.current ? new AbortController() : asked.current.stop
    asked.current = { text, stop }
    setList(after === undefined ? { items: [], loading: true } : { ...now.current, loading: true, failed: undefined })
    const answer = await source(text, after, stop.signal)
    if (stop.signal.aborted) return
    setList(answer.ok ? { items: [...after === undefined ? [] : now.current.items, ...answer.result.items], next: answer.result.next, missing: answer.result.missing, loading: false } : { ...now.current, loading: false, failed: answer })
  }
  const show = (text: string, wait = 0) => {
    setOpen(true); setActive(-1); wanted.current = undefined
    clearTimeout(timer.current)
    if (wait) { asked.current?.stop.abort(); setList({ items: [], loading: true }); timer.current = window.setTimeout(() => void load(text), wait) } else void load(text)
  }
  const hide = () => { clearTimeout(timer.current); asked.current?.stop.abort(); asked.current = undefined; setOpen(false); setActive(-1) }
  const pick = (item: Item) => { hide(); changed.current = false; onPick(item); onDone?.('picked') }
  const more = () => { if (now.current.next && !now.current.loading) void load(asked.current?.text ?? '', now.current.next) }

  useEffect(() => { if (wanted.current !== undefined && list.items.length > wanted.current) { setActive(wanted.current); wanted.current = undefined } }, [list])
  useEffect(() => () => { clearTimeout(timer.current); asked.current?.stop.abort() }, [])
  useEffect(() => { if (inCell) { input.current?.focus(); input.current?.select(); show('') } }, []) // eslint-disable-line
  useLayoutEffect(() => { if (open) hide() }, [moves]) // eslint-disable-line
  useLayoutEffect(() => { if (open) popup.current?.showPopover() }, [open])
  useLayoutEffect(() => { popup.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }) }, [active])

  const move = (to: number) => {
    const { items, next } = now.current
    wanted.current = to >= items.length && next ? items.length : undefined
    if (wanted.current !== undefined) { more(); return }
    setActive(Math.max(0, Math.min(to, items.length - 1)))
  }
  const keyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey) return
    const taken = () => { event.preventDefault(); event.stopPropagation() }
    switch (event.key) {
      case 'ArrowDown': taken(); if (!open) show(''); else if (list.items.length) move(active < 0 ? Math.max(0, list.items.findIndex(item => item.value === value)) : active + 1); break
      case 'ArrowUp': if (open) { taken(); if (event.altKey) hide(); else if (list.items.length) move(active < 0 ? list.items.length - 1 : active - 1) } break
      case 'PageDown': if (open && list.items.length) { taken(); move(active + 10) } break
      case 'PageUp': if (open && list.items.length) { taken(); move(active - 10) } break
      case 'Enter':
        taken()
        if (open && list.items[active]) pick(list.items[active])
        else { hide(); changed.current = false; onDone?.('enter') }
        break
      case 'Escape': if (open || inCell) { taken(); hide(); onDone?.('escape') } break
    }
  }
  const describe = list.loading ? 'Loading' : list.missing ? `${list.missing} comes first. It has no value that can be used yet.` : list.failed ? '' : list.items.length ? `${list.items.length}${list.next ? ' shown, more follow. Type to search.' : ` found`}` : 'Nothing found'

  return <div className="combo" ref={root} data-draft={draft || undefined} onBlur={event => {
    if (root.current?.contains(event.relatedTarget as Node | null)) return
    if (open) hide()
    if (changed.current || inCell) { changed.current = false; onDone?.('left') }
  }}>
    <input ref={input} id={id} className="property-input" type="text" role="combobox" autoComplete="off" spellCheck={false} maxLength={4000} aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined} aria-label={named ? label : undefined} {...aria} placeholder={placeholder} value={value} style={{ anchorName: anchor } as object}
      onChange={event => { changed.current = true; onType(event.target.value); show(event.target.value, 150) }} onKeyDown={keyDown} onClick={() => { if (!open) show('') }} />
    <span className="combo-arrow"><Icon name="chevron-down" /></span>
    {open && <div ref={popup} className="combo-popup" popover="manual" style={{ positionAnchor: anchor } as object} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); input.current?.focus(); hide(); if (inCell) onDone?.('escape') } }}>
      <div id={listId} role="listbox" aria-label={label} tabIndex={-1} onScroll={event => { const at = event.currentTarget; if (list === now.current && at.scrollTop + at.clientHeight > at.scrollHeight - 80) more() }} onMouseDown={event => event.preventDefault()}>
        {list.items.map((item, index) => <div key={index} id={`${listId}-${index}`} role="option" aria-selected={item.value === value} data-active={index === active || undefined} onClick={() => pick(item)}>
          <span>{item.value}</span>{item.detail && <span className="combo-detail">{item.detail}</span>}
        </div>)}
      </div>
      {list.failed && (list.failed.why === 'gone' ? <p className="combo-note" role="status">{list.failed.message} You can type the value.</p>
        : <InlineError message={list.failed.message} note="You can still type the value." copy={false} actions={[{ label: 'Try again', run: () => { input.current?.focus(); show(asked.current?.text ?? '') } }]} />)}
      {!list.failed && <p className="combo-note" role="status">{describe}</p>}
    </div>}
  </div>
}
