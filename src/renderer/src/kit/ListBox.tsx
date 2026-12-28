import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react'
import { TypeAheadBuffer } from '../explorer/tree-model'
import PathText from './PathText'
import { listBoxDrag, listBoxDragged, listBoxMove, listBoxPress, listBoxSelection, typeAheadMatch, type ListBoxDrag, type ListBoxMove } from './list-box'

export interface ListBoxItem {
  readonly value: string
  readonly label: string
  /** The label is a file's path: where it is too long the folder is cut, never the file's name. */
  readonly path?: boolean
  /** The heading the item stands under; items of one group follow each other. */
  readonly group?: string
}

interface Props {
  readonly id: string
  /** The element that names the list (its caption). */
  readonly labelledBy: string
  readonly items: readonly ListBoxItem[]
  readonly selected: readonly string[]
  readonly multiple?: boolean
  /** How many rows show before the list scrolls. */
  readonly rows?: number
  onChange(selected: readonly string[]): void
  /** A double click on a row, which chooses it as OK does. Enter is the dialog's. */
  onActivate?(): void
}

const Row = memo(function Row({ id, index, label, path, selected, active }: { id: string; index: number; label: string; path?: boolean; selected: boolean; active: boolean }) {
  return <div id={id} role="option" aria-selected={selected} data-index={index} data-active={active || undefined} aria-label={path ? label : undefined} title={label}>{path ? <PathText path={label} /> : label}</div>
})

/**
 * A list to choose from, with a native list box's keys, type-ahead and mouse. A native `<select size>` draws its selected row in the
 * browser's own colors while it has the focus, whatever the theme says, so a dialog's list is this instead.
 */
export default function ListBox({ id, labelledBy, items, selected, multiple = false, rows = 9, onChange, onActivate }: Props) {
  const list = useRef<HTMLDivElement>(null), typed = useRef<TypeAheadBuffer>(undefined), dragging = useRef<ListBoxDrag>(undefined)
  const values = useMemo(() => items.map(item => item.value), [items])
  const groups = useMemo(() => {
    const found: { readonly label?: string; readonly from: number; readonly items: ListBoxItem[] }[] = []
    items.forEach((item, index) => { const last = found.at(-1); if (last && last.label === item.group) last.items.push(item); else found.push({ label: item.group, from: index, items: [item] }) })
    return found
  }, [items])
  const chosen = useMemo(() => new Set(selected), [selected])
  // The row the keys are on. It follows the selection, which the owner can change; only a multiple list's can stand apart from it.
  const [at, setAt] = useState<string>()
  const active = values.indexOf(at !== undefined && (multiple || chosen.has(at)) ? at : selected[0] ?? '')
  const anchor = useRef<string>(undefined)
  const anchorIndex = () => values.indexOf(anchor.current ?? selected[0] ?? '')
  const apply = (move: ListBoxMove, next = listBoxSelection(values, selected, move, anchorIndex())) => {
    if (move.select === 'one' || move.select === 'toggle') anchor.current = values[move.index]
    setAt(values[move.index])
    if (next.length !== selected.length || next.some((value, index) => value !== selected[index])) onChange(next)
  }
  useLayoutEffect(() => {
    // The first row brings its group's heading with it.
    if (active === 0 && list.current) list.current.scrollTop = 0
    else if (active > 0) list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buffer = typed.current ??= new TypeAheadBuffer()
    const row = event.currentTarget.querySelector<HTMLElement>('[role="option"]')?.offsetHeight
    const page = Math.max(1, (row ? Math.floor(event.currentTarget.clientHeight / row) : rows) - 1)
    const move = event.key === ' ' && buffer.value ? undefined : listBoxMove(event, items.length, active, page, multiple)
    if (move) apply(move)
    else if (multiple && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'a') onChange(values)
    else {
      const text = buffer.accept({ key: event.key, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, isComposing: event.nativeEvent.isComposing })
      // Space would scroll the list a page away from its row.
      if (text === undefined && event.key !== ' ') return
      const match = text === undefined ? undefined : typeAheadMatch(items, text, active)
      if (match !== undefined) apply({ index: match, select: 'one' })
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const rowAt = (event: MouseEvent<HTMLDivElement>) => {
    const index = (event.target as Element).closest('[role="option"]')?.getAttribute('data-index')
    return index === null || index === undefined ? undefined : Number(index)
  }
  const press = (event: MouseEvent<HTMLDivElement>) => {
    const index = rowAt(event)
    if (event.button !== 0 || index === undefined) return
    const move = { index, select: listBoxPress(event, multiple) }
    dragging.current = listBoxDrag(values, selected, move)
    apply(move)
  }
  // The button held down selects as the pointer crosses rows, as a native list box does; a release elsewhere ends it.
  const drag = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.buttons & 1)) dragging.current = undefined
    const held = dragging.current, index = rowAt(event)
    if (!held || index === undefined || index === active) return
    if (multiple) apply({ index, select: 'range' }, listBoxDragged(values, held, anchorIndex(), index))
    else apply({ index, select: 'one' })
  }
  return <div ref={list} id={id} className="list-box" role="listbox" tabIndex={0} aria-labelledby={labelledBy} aria-multiselectable={multiple || undefined}
    aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined} style={{ '--list-box-rows': rows } as CSSProperties}
    onKeyDown={keyDown} onMouseDown={press} onMouseMove={drag} onMouseUp={() => { dragging.current = undefined }} onDoubleClick={event => { if (rowAt(event) !== undefined) onActivate?.() }}>
    {groups.map(group => {
      const options = group.items.map((item, offset) => {
        const index = group.from + offset
        return <Row key={item.value} id={`${id}-${index}`} index={index} label={item.label} path={item.path} selected={chosen.has(item.value)} active={index === active} />
      })
      return group.label === undefined ? options : <div key={group.label} role="group" aria-label={group.label}><div className="list-box-group" aria-hidden="true">{group.label}</div>{options}</div>
    })}
  </div>
}
