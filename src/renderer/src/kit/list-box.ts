// A list box's keys and type-ahead (ListBox.tsx, ServerPicker.tsx), without the DOM, so Node tests pin them.

/** What a key or a press does to the row it reaches: selects it alone, extends to it from the anchor, toggles it, or only moves there. */
export type ListBoxSelect = 'one' | 'range' | 'toggle' | 'move'
export interface ListBoxMove { readonly index: number; readonly select: ListBoxSelect }
export interface ListBoxKey { readonly key: string; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean; readonly altKey: boolean }

/**
 * Where a key goes in a list of `count` rows from row `active` (-1: none), as in a native list box: the arrows, Home, End and a page
 * at a time select as they move; in a multiple list Shift extends, Ctrl only moves and Space toggles. Undefined for any other key.
 */
export function listBoxMove(event: ListBoxKey, count: number, active: number, page: number, multiple: boolean): ListBoxMove | undefined {
  if (!count || event.altKey) return undefined
  const last = count - 1, control = event.ctrlKey || event.metaKey
  if (event.key === ' ') return multiple && active >= 0 ? { index: active, select: 'toggle' } : undefined
  const to = event.key === 'ArrowDown' ? active + 1 : event.key === 'ArrowUp' ? active - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? last
    : event.key === 'PageDown' ? active + page : event.key === 'PageUp' ? active - page : undefined
  if (to === undefined) return undefined
  return { index: Math.min(last, Math.max(0, to)), select: !multiple ? 'one' : event.shiftKey ? 'range' : control ? 'move' : 'one' }
}

/** What a press on a row does: Shift extends and Ctrl (⌘) toggles in a multiple list; otherwise the row alone is selected. */
export const listBoxPress = (event: Omit<ListBoxKey, 'key' | 'altKey'>, multiple: boolean): ListBoxSelect =>
  !multiple ? 'one' : event.shiftKey ? 'range' : event.ctrlKey || event.metaKey ? 'toggle' : 'one'

/** The selected values, in the list's order, after `move`; `anchor` is the row the last plain selection was on. */
export function listBoxSelection(values: readonly string[], selected: readonly string[], { index, select }: ListBoxMove, anchor: number): readonly string[] {
  if (select === 'move') return selected
  if (select === 'one') return [values[index]!]
  if (select === 'range') {
    const from = anchor < 0 ? index : anchor
    return values.slice(Math.min(from, index), Math.max(from, index) + 1)
  }
  const chosen = new Set(selected), value = values[index]!
  if (!chosen.delete(value)) chosen.add(value)
  return values.filter(item => chosen.has(item))
}

/** What a held press started from: a Ctrl (⌘) press keeps the rows selected before it and gives the rows it is dragged over the state its own row
 *  got; any other press let the rest go. */
export interface ListBoxDrag { readonly before: readonly string[]; readonly on: boolean }
export const listBoxDrag = (values: readonly string[], selected: readonly string[], { index, select }: ListBoxMove): ListBoxDrag =>
  select === 'toggle' ? { before: selected, on: !selected.includes(values[index]!) } : { before: [], on: true }

/** The selected values while a press on row `anchor` is dragged to row `index`: the rows between take the state the press gave its
 *  row, and every other row the one it had before. */
export function listBoxDragged(values: readonly string[], { before, on }: ListBoxDrag, anchor: number, index: number): readonly string[] {
  const kept = new Set(before), from = Math.min(anchor < 0 ? index : anchor, index), to = Math.max(anchor, index)
  return values.filter((value, at) => at >= from && at <= to ? on : kept.has(value))
}

/** The option a type-ahead prefix reaches: the next one after `from` whose name starts with it (one letter typed again cycles). */
export function typeAheadMatch(options: readonly { readonly label: string }[], prefix: string, from: number): number | undefined {
  const lower = prefix.toLowerCase(), cycling = [...lower].every(letter => letter === lower[0])
  const start = cycling ? from + 1 : Math.max(0, from)
  for (let step = 0; step < options.length; step++) {
    const index = (start + step) % options.length, label = options[index]!.label.toLowerCase()
    if (label.startsWith(lower) || (cycling && label.startsWith(lower[0]!))) return index
  }
  return undefined
}
