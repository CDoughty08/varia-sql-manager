// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ScrollStrip from '../src/renderer/src/kit/ScrollStrip'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
  const parts = async (arrows?: 'around' | 'after', end?: string) => {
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
})
