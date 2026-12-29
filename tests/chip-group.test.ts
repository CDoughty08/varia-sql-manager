// @vitest-environment happy-dom
// A row of filter chips too narrow for its chips scrolls sideways: a pressed chip, which filters what is shown, stays in view.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { Chip, ChipGroup } from '../src/renderer/src/kit/Chip'
import ScrollStrip from '../src/renderer/src/kit/ScrollStrip'
import Segmented from '../src/renderer/src/kit/Segmented'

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

it('turns the wheel horizontally and stops page scroll while room remains, then yields at each end (ChipGroup, ScrollStrip, Segmented)', () => {
  const cases = [
    {
      name: 'ChipGroup', selector: '.chip-group',
      element: createElement(ChipGroup, { label: 'Events', scroll: true, children: createElement(Chip, { label: 'All', pressed: true, onToggle: () => {} }) })
    },
    {
      name: 'ScrollStrip', selector: '.scroll-strip-viewport',
      element: createElement(ScrollStrip, { className: 'test-strip', label: 'Tools', chosen: 'a', children: createElement('button', { type: 'button', 'data-strip-chosen': '' }, 'A') })
    },
    {
      name: 'Segmented', selector: '.segmented',
      element: createElement(Segmented, { id: 'test-seg', label: 'Window', scroll: true, value: '1', onChange: () => {}, segments: [{ value: '1', label: '1h' }, { value: '24', label: '24h' }] })
    }
  ] as const

  for (const { name, selector, element } of cases) {
    const spy = vi.spyOn(HTMLElement.prototype, 'addEventListener')
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    act(() => root.render(element))
    const hasNonPassiveWheel = spy.mock.calls.some(([type, , opts]) => type === 'wheel' && typeof opts === 'object' && opts !== null && opts.passive === false)
    expect(hasNonPassiveWheel, `${name} registers non-passive wheel listener`).toBe(true)
    spy.mockRestore()

    const row = host.querySelector<HTMLElement>(selector)!
    Object.defineProperties(row, { clientWidth: { configurable: true, get: () => 200 }, scrollWidth: { configurable: true, get: () => 500 } })
    row.scrollLeft = 0

    // Turning down moves horizontally and consumes the wheel event so the page does not scroll with it.
    const down = new WheelEvent('wheel', { deltaY: 120, cancelable: true })
    row.dispatchEvent(down)
    expect([down.defaultPrevented, row.scrollLeft], `${name} wheel right`).toEqual([true, 120])

    // Turning up at the left edge cannot scroll the strip further: let the page take it.
    row.scrollLeft = 0
    const atStart = new WheelEvent('wheel', { deltaY: -80, cancelable: true })
    row.dispatchEvent(atStart)
    expect([atStart.defaultPrevented, row.scrollLeft], `${name} yields at start`).toEqual([false, 0])

    // Reaching the right edge clamps and consumes; a further turn past the end yields to the page.
    row.scrollLeft = 260
    const toEnd = new WheelEvent('wheel', { deltaY: 100, cancelable: true })
    row.dispatchEvent(toEnd)
    expect([toEnd.defaultPrevented, row.scrollLeft], `${name} clamps at end`).toEqual([true, 300])
    const pastEnd = new WheelEvent('wheel', { deltaY: 100, cancelable: true })
    row.dispatchEvent(pastEnd)
    expect([pastEnd.defaultPrevented, row.scrollLeft], `${name} yields at end`).toEqual([false, 300])
  }
})
