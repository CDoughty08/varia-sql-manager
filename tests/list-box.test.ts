// @vitest-environment happy-dom
// ListBox (Select Schema, Select Database Owner, Select Objects, Select backup devices): a native list box's keys, type-ahead and mouse, with the
// theme's selection colors, which a native one does not take while it has the focus.
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ListBox, { type ListBoxItem } from '../src/renderer/src/kit/ListBox'
import { listBoxDrag, listBoxDragged, listBoxMove, listBoxPress, listBoxSelection } from '../src/renderer/src/kit/list-box'
import { stylesheetRules } from './fixtures/css-rules'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const key = (name: string, held: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) => ({ key: name, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...held })

describe('list box keys', () => {
  it('moves and selects within the list, a page at a time too', () => {
    const to = (name: string, active: number) => listBoxMove(key(name), 20, active, 8, false)
    expect([to('ArrowDown', 3), to('ArrowUp', 3), to('Home', 3), to('End', 3), to('PageDown', 3), to('PageUp', 3)].map(move => move?.index)).toEqual([4, 2, 0, 19, 11, 0])
    expect([to('ArrowDown', 19), to('ArrowDown', -1), to('ArrowUp', -1)].map(move => move?.index)).toEqual([19, 0, 0])
    expect(to('ArrowDown', 3)?.select).toBe('one')
    expect([to('Enter', 3), to(' ', 3), to('a', 3), listBoxMove(key('ArrowDown', { altKey: true }), 20, 3, 8, false), listBoxMove(key('ArrowDown'), 0, -1, 8, false)]).toEqual(Array(5).fill(undefined))
  })

  it('extends, moves alone and toggles only in a multiple list', () => {
    expect(listBoxMove(key('ArrowDown', { shiftKey: true }), 5, 1, 3, true)).toEqual({ index: 2, select: 'range' })
    expect(listBoxMove(key('ArrowDown', { ctrlKey: true }), 5, 1, 3, true)).toEqual({ index: 2, select: 'move' })
    expect(listBoxMove(key(' ', { ctrlKey: true }), 5, 1, 3, true)).toEqual({ index: 1, select: 'toggle' })
    expect(listBoxMove(key('ArrowDown', { shiftKey: true }), 5, 1, 3, false)).toEqual({ index: 2, select: 'one' })
    expect([listBoxPress(key('', { metaKey: true }), true), listBoxPress(key('', { shiftKey: true }), true), listBoxPress(key('', { ctrlKey: true }), false)]).toEqual(['toggle', 'range', 'one'])
    const values = ['a', 'b', 'c', 'd']
    expect(listBoxSelection(values, ['b'], { index: 3, select: 'range' }, 1)).toEqual(['b', 'c', 'd'])
    expect(listBoxSelection(values, ['d'], { index: 0, select: 'toggle' }, 3)).toEqual(['a', 'd'])
    expect(listBoxSelection(values, ['a', 'd'], { index: 0, select: 'toggle' }, 0)).toEqual(['d'])
    expect(listBoxSelection(values, ['a'], { index: 2, select: 'move' }, 0)).toEqual(['a'])
  })

  it('keeps the earlier choices while a Ctrl press is dragged, and lets them go while a plain one is', () => {
    const values = ['a', 'b', 'c', 'd', 'e', 'f']
    const added = listBoxDrag(values, ['a', 'b'], { index: 4, select: 'toggle' }), removed = listBoxDrag(values, ['a', 'b', 'c', 'f'], { index: 1, select: 'toggle' })
    expect([5, 2, 4].map(index => listBoxDragged(values, added, 4, index))).toEqual([['a', 'b', 'e', 'f'], ['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'e']])
    // A row toggled off takes the rows it is dragged over with it.
    expect(listBoxDragged(values, removed, 1, 2)).toEqual(['a', 'f'])
    for (const select of ['one', 'range'] as const) expect(listBoxDragged(values, listBoxDrag(values, ['a', 'b'], { index: 4, select }), 4, 5)).toEqual(['e', 'f'])
  })
})

describe('ListBox', () => {
  function show(items: readonly ListBoxItem[], start: readonly string[], multiple = false) {
    const activate = vi.fn(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    function Owner() {
      const [selected, setSelected] = useState(start)
      return createElement('div', null, createElement('span', { id: 'caption' }, 'Logins:'), createElement(ListBox, { id: 'logins', labelledBy: 'caption', items, selected, multiple, onChange: setSelected, onActivate: activate }))
    }
    act(() => root.render(createElement(Owner)))
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!
    const option = (name: string) => [...list.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === name)!
    return {
      list, activate, option,
      press: (name: string, held: KeyboardEventInit = {}) => { const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...held }); act(() => { list.dispatchEvent(event) }); return event },
      mouse: (type: string, name: string, held: MouseEventInit = {}) => act(() => { option(name).dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, ...held })) }),
      selected: () => [...list.querySelectorAll('[aria-selected="true"]')].map(item => item.textContent),
      active: () => document.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.textContent
    }
  }
  const logins = ['AppUser', 'reporting', 'sa', 'sales'].map(name => ({ value: name, label: name }))

  it('selects one row by arrow, typed letters and press, and leaves Enter to the dialog', () => {
    const box = show(logins, ['sa'])
    expect([box.list.tabIndex, box.selected(), box.active()]).toEqual([0, ['sa'], 'sa'])
    box.press('ArrowUp')
    expect([box.selected(), box.active()]).toEqual([['reporting'], 'reporting'])
    for (const letter of 'sal') box.press(letter)
    expect(box.selected()).toEqual(['sales'])
    expect(box.press('Enter').defaultPrevented).toBe(false)
    expect(box.press('Escape').defaultPrevented).toBe(false)
    box.mouse('mousedown', 'AppUser')
    box.mouse('mousemove', 'reporting')
    expect(box.selected()).toEqual(['reporting'])
    box.mouse('mouseup', 'reporting')
    box.mouse('mousemove', 'sa')
    expect(box.selected()).toEqual(['reporting'])
    box.mouse('dblclick', 'reporting')
    expect(box.activate).toHaveBeenCalledOnce()
    expect(box.option('sa').title).toBe('sa')
  })

  it('selects several rows under their groups with Shift, Ctrl and Ctrl+A', () => {
    const box = show([...logins.map(item => ({ ...item, group: 'Logins' })), { value: 'role', label: 'sysadmin', group: 'Server roles' }], [], true)
    expect(box.list.getAttribute('aria-multiselectable')).toBe('true')
    expect([...box.list.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'))).toEqual(['Logins', 'Server roles'])
    box.mouse('mousedown', 'reporting')
    box.mouse('mousedown', 'sales', { shiftKey: true })
    expect(box.selected()).toEqual(['reporting', 'sa', 'sales'])
    box.mouse('mousedown', 'sysadmin', { ctrlKey: true })
    box.mouse('mousedown', 'sa', { ctrlKey: true })
    expect(box.selected()).toEqual(['reporting', 'sales', 'sysadmin'])
    box.press('ArrowUp', { ctrlKey: true })
    expect([box.active(), box.selected()]).toEqual(['reporting', ['reporting', 'sales', 'sysadmin']])
    box.press('Home')
    expect(box.selected()).toEqual(['AppUser'])
    // A slip onto the next row while Ctrl+clicking drops none of the rows chosen before, and going back undoes it.
    box.mouse('mousedown', 'sa', { ctrlKey: true })
    box.mouse('mousemove', 'sales', { ctrlKey: true })
    expect(box.selected()).toEqual(['AppUser', 'sa', 'sales'])
    box.mouse('mousemove', 'sa', { ctrlKey: true })
    box.mouse('mouseup', 'sa')
    expect(box.selected()).toEqual(['AppUser', 'sa'])
    box.press('a', { ctrlKey: true })
    expect(box.selected()).toHaveLength(5)
  })

  it('draws the selection in the theme\'s list colors, and in the system\'s under forced colors', () => {
    const selection = stylesheetRules().filter(({ selector }) => selector.includes('.list-box') && selector.includes('[aria-selected="true"]'))
    const background = (forced: boolean) => selection.filter(({ at }) => !!at.length === forced).map(({ declarations }) => declarations.find(({ property }) => property === 'background')?.value)
    expect(background(false)).toEqual(['var(--varia-list-inactiveSelectionBackground)', 'var(--varia-list-activeSelectionBackground)'])
    expect(background(true)).toEqual(['Highlight'])
  })
})
