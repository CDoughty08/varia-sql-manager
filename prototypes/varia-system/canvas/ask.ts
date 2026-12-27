// What opens over the canvas and never moves it: a question with choices, and a list to pick a step or container from.
export interface Answer<T> { readonly label: string; readonly value: T }
export interface Row { readonly id: string; readonly name: string; readonly where: string; /** Why it cannot be picked. */ readonly no?: string }

function make<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  return element
}

/** Opens a box close to a place of the window and keeps the keys in it. It closes with an answer, or without one by Esc or a click elsewhere. */
function open<T>(place: { readonly x: number; readonly y: number }, box: HTMLElement, back: HTMLElement, fill: (close: (value: T | undefined) => void) => HTMLElement): Promise<T | undefined> {
  return new Promise(done => {
    const outside = (event: PointerEvent) => { if (!box.contains(event.target as Node)) { event.preventDefault(); event.stopPropagation(); close(undefined) } }
    const close = (value: T | undefined) => { removeEventListener('pointerdown', outside, true); box.remove(); back.focus(); done(value) }
    const first = fill(close)
    box.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); close(undefined) }
      if (event.key === 'Tab') { const all = [...box.querySelectorAll<HTMLElement>('button, input')]; event.preventDefault(); all[(all.indexOf(document.activeElement as HTMLElement) + (event.shiftKey ? -1 : 1) + all.length) % all.length]!.focus() }
      event.stopPropagation()
    })
    document.body.append(box)
    const { width, height } = box.getBoundingClientRect()
    box.style.left = `${Math.max(8, Math.min(place.x, innerWidth - width - 8))}px`
    box.style.top = `${Math.max(48, Math.min(place.y, innerHeight - height - 8))}px`
    addEventListener('pointerdown', outside, true)
    first.focus()
  })
}

/** The first answer has the focus, so Enter takes it. The arrows go to the others. */
export function ask<T>(place: { readonly x: number; readonly y: number }, back: HTMLElement, title: string, lines: readonly string[], answers: readonly Answer<T>[]): Promise<T | undefined> {
  const box = make('div', { className: 'over' }, { role: 'alertdialog', 'aria-labelledby': 'over-title', 'aria-describedby': 'over-text' })
  return open<T>(place, box, back, close => {
    const most = 5, shown = lines.length > most + 1 ? [...lines.slice(0, most), `And ${lines.length - most} more changes like these.`] : lines
    const list = make('ul', { id: 'over-text' })
    list.append(...shown.map(line => make('li', { textContent: line })))
    const buttons = answers.map(({ label, value }) => { const button = make('button', { textContent: label, type: 'button' }); button.addEventListener('click', () => close(value)); return button })
    const row = make('div', { className: 'answers' })
    row.append(...buttons)
    row.addEventListener('keydown', event => {
      const by = /^Arrow(Right|Down)$/.test(event.key) ? 1 : /^Arrow(Left|Up)$/.test(event.key) ? -1 : 0
      if (by) { event.preventDefault(); buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + by + buttons.length) % buttons.length]!.focus() }
    })
    box.append(make('h2', { id: 'over-title', textContent: title }), ...lines.length ? [list] : [], row)
    return buttons[0]!
  })
}

/** A list that typing makes shorter. What cannot be picked stays in it with the reason. */
export function pick(place: { readonly x: number; readonly y: number }, back: HTMLElement, title: string, find: (words: string) => readonly Row[]): Promise<string | undefined> {
  const box = make('div', { className: 'over pick' }, { role: 'dialog', 'aria-label': title })
  return open<string>(place, box, back, close => {
    const input = make('input', { type: 'text', spellcheck: false, maxLength: 200 }, { role: 'combobox', 'aria-label': title, 'aria-expanded': 'true', 'aria-controls': 'over-list', 'aria-autocomplete': 'list' })
    const list = make('div', { id: 'over-list' }, { role: 'listbox', 'aria-label': title })
    let rows: readonly Row[] = [], at = 0
    const take = (row: Row | undefined) => { if (row && row.no === undefined) close(row.id) }
    const mark = () => {
      [...list.children].forEach((child, place) => child.setAttribute('aria-selected', String(place === at)))
      const now = list.children[at]
      now?.scrollIntoView({ block: 'nearest' })
      if (now) input.setAttribute('aria-activedescendant', now.id); else input.removeAttribute('aria-activedescendant')
    }
    const show = () => {
      rows = find(input.value); at = Math.max(0, rows.findIndex(row => row.no === undefined))
      list.replaceChildren(...rows.map((row, place) => {
        const option = make('div', { id: `over-${place}` }, { role: 'option', 'aria-disabled': String(row.no !== undefined) })
        option.append(make('b', { textContent: row.name }), make('span', { textContent: row.no ?? row.where }))
        option.addEventListener('click', () => take(row))
        return option
      }))
      mark()
    }
    input.addEventListener('input', show)
    input.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (rows.length) at = (at + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length; mark() } else if (event.key === 'Enter') { event.preventDefault(); take(rows[at]) }
    })
    box.append(input, list)
    show()
    return input
  })
}
