// @vitest-environment happy-dom
// A row of filter chips too narrow for its chips scrolls sideways: a pressed chip, which filters what is shown, stays in view.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { Chip, ChipGroup } from '../src/renderer/src/kit/Chip'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

it('brings the pressed chip into view when the row gets narrower or another control presses it, and stays still under a press in the row', () => {
  const names = ['All', 'Problems', 'Information', 'Warning', 'Error'], chipWidth = 100
  let width = 500
  const resized = new Set<() => void>(), Observer = globalThis.ResizeObserver
  globalThis.ResizeObserver = class { constructor(private readonly run: () => void) { resized.add(run) } observe() {} unobserve() {} disconnect() { resized.delete(this.run) } } as unknown as typeof ResizeObserver
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove(); globalThis.ResizeObserver = Observer })
  const group = () => host.querySelector<HTMLElement>('.chip-group')!
  const show = (...pressed: string[]) => act(() => root.render(createElement(ChipGroup, { label: 'Types', scroll: true, children: names.map(name => createElement(Chip, { key: name, label: name, pressed: pressed.includes(name), onToggle: () => {} })) })))
  const resize = (to: number) => { width = to; act(() => { for (const run of [...resized]) run() }) }
  show('Error')
  const box = (left: number, wide: number) => ({ left, right: left + wide, width: wide }) as DOMRect
  Object.defineProperties(group(), { clientWidth: { get: () => width }, scrollWidth: { get: () => names.length * chipWidth } })
  group().getBoundingClientRect = () => box(0, width)
  for (const [at, chip] of [...group().children].entries()) chip.getBoundingClientRect = () => box(at * chipWidth - group().scrollLeft, chipWidth)
  resize(300)
  expect(group().scrollLeft).toBe(200)
  // Room again for what it has: nothing to do.
  resize(400)
  expect(group().scrollLeft).toBe(200)
  // Pressed from elsewhere: a chip cut at the start comes in at the start.
  show('Problems')
  expect(group().scrollLeft).toBe(100)
  // One of them in view is enough.
  show('Problems', 'All')
  expect(group().scrollLeft).toBe(100)
  // Pressed in the row, by a pointer or a key, the row stays where it is.
  group().querySelector<HTMLElement>('button')!.focus()
  show('All')
  expect(group().scrollLeft).toBe(100)
  // None pressed leaves it alone too.
  show()
  resize(250)
  expect(group().scrollLeft).toBe(100)
})
