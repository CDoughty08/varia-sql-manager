// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const observed = vi.hoisted(() => ({ changed: undefined as (() => void) | undefined }))
vi.mock('../src/renderer/src/core/windows', async importOriginal => ({ ...await importOriginal<object>(), observeResize: (_: unknown, changed: () => void) => { observed.changed = changed; return { dispose() {} } } }))
import ScrollStrip from '../src/renderer/src/kit/ScrollStrip'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks() })

/** Ten 100 px tabs in a strip `width` px wide. */
async function strip(chosen: number, role = 'tab') {
  let width = 1_200
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  const view = () => host.querySelector<HTMLElement>('.scroll-strip-viewport')
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.className === 'scroll-strip-content' ? 1_000 : 0 })
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(() => 1_000)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const at = Number(this.getAttribute('data-at') ?? 0), left = at * 100 - (view()?.scrollLeft ?? 0)
    return { left, right: left + 100, width: 100, top: 0, bottom: 20, height: 20, x: left, y: 0 } as DOMRect
  })
  const draw = (index: number) => act(async () => root.render(createElement(ScrollStrip, { label: 'Things', className: 'x', chosen: '[aria-selected="true"]',
    children: Array.from({ length: 10 }, (_, at) => createElement('button', { key: at, role, 'data-at': at, 'aria-selected': at === index }, `Tab ${at}`)) })))
  await draw(chosen)
  return { host, view: () => view()!, draw, resize: (next: number) => act(async () => { width = next; observed.changed!() }), grow: () => act(async () => observed.changed!()) }
}

it('brings the chosen item back into view as the row narrows, behind arrows, and leaves the user\'s own scrolling alone', async () => {
  const fx = await strip(9)
  expect([fx.view().scrollLeft, fx.host.querySelectorAll('.icon-button').length]).toEqual([0, 0])
  await fx.resize(400)
  expect(fx.view().scrollLeft).toBe(600)
  expect([...fx.host.querySelectorAll('.icon-button')].map(button => button.getAttribute('aria-label'))).toEqual(['Scroll Things left', 'Scroll Things right'])
  fx.view().scrollLeft = 0
  await fx.grow()
  expect(fx.view().scrollLeft).toBe(0)
  await fx.draw(6)
  expect(fx.view().scrollLeft).toBeGreaterThanOrEqual(300)
})

it('shows a tab chosen in the row whole, and keeps the row still under a chip', async () => {
  for (const [role, moves] of [['tab', true], ['button', false]] as const) {
    const fx = await strip(0, role)
    await fx.resize(350)
    act(() => fx.host.querySelector<HTMLElement>('[data-at="3"]')!.focus())
    await fx.draw(3)
    expect(fx.view().scrollLeft > 0, role).toBe(moves)
  }
})

it('scrolls a row with a choice under a plain wheel', async () => {
  const fx = await strip(0)
  await fx.resize(400)
  const wheel = (init: WheelEventInit) => act(async () => { fx.view().dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init })) })
  await wheel({ deltaY: 120 })
  expect(fx.view().scrollLeft).toBe(120)
  await wheel({ deltaY: -50 })
  expect(fx.view().scrollLeft).toBe(70)
})

describe('scroll strip arrows', () => {
  let host: HTMLElement, root: Root, wide: boolean
  beforeEach(() => {
    wide = false
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => wide ? 600 : 300)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks() })
  const parts = async (arrows?: 'around' | 'after' | 'between', end?: string) => {
    await act(async () => root.render(createElement(ScrollStrip, { key: String(wide), label: 'Tools', className: 'tools', arrows, end, children: 'Controls' })))
    return [...host.querySelector('.scroll-strip')!.children].map(element => element.getAttribute('aria-label') ?? (element.className === 'scroll-strip-end' ? 'pinned' : 'controls'))
  }

  it('shows none while the controls fit, and one on each side when they do not', async () => {
    expect(await parts()).toEqual(['controls'])
    wide = true
    expect(await parts()).toEqual(['Scroll Tools left', 'controls', 'Scroll Tools right'])
  })
  it('keeps both after the controls when asked, so nothing moves as they appear', async () => {
    expect(await parts('after')).toEqual(['controls'])
    wide = true
    expect(await parts('after')).toEqual(['controls', 'Scroll Tools left', 'Scroll Tools right'])
    // What joins the pinned controls later leaves the arrows where they are, too.
    expect(await parts('after', 'New')).toEqual(['controls', 'pinned', 'Scroll Tools left', 'Scroll Tools right'])
    expect(await parts('around', 'New')).toEqual(['Scroll Tools left', 'controls', 'Scroll Tools right', 'pinned'])
  })
  it('keeps them between the controls and what stays in view when asked, so neither moves', async () => {
    expect(await parts('between')).toEqual(['controls'])
    wide = true
    expect(await parts('between', 'New')).toEqual(['controls', 'Scroll Tools left', 'Scroll Tools right', 'pinned'])
  })
})
