// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import FoldedPanels from '../src/renderer/src/results/FoldedPanels'
import { cellPreviewRequests } from '../src/renderer/src/results/cell-preview'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const host = document.createElement('section')
host.dataset.outputPanel = 'results'
document.body.append(host)
let root: ReturnType<typeof createRoot> | undefined
function render(preview = true) {
  const current = root ??= createRoot(host)
  act(() => current.render(createElement(FoldedPanels, {
    tabId: 'q', profile: createElement('aside', null, 'Profile'),
    preview: preview ? createElement('aside', null, 'Preview') : null,
    pivot: createElement('aside', null, 'Pivot')
  })))
}
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  cellPreviewRequests.clearAll()
})

describe('folded Results panels', () => {
  it('mounts only the open panel, restores keyboard focus and releases it on dismissal', () => {
    render()
    const buttons = host.querySelectorAll('button')
    expect(buttons).toHaveLength(3)
    expect(host.querySelector('aside')).toBeNull()
    act(() => buttons[0]!.click())
    expect(host.querySelector('aside')?.textContent).toBe('Profile')
    act(() => buttons[1]!.click())
    expect(host.querySelectorAll('aside')).toHaveLength(1)
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toBe('Preview')
    expect(document.activeElement).toBe(dialog)
    act(() => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('aside')).toBeNull()
    expect(document.activeElement).toBe(buttons[1])
    act(() => buttons[2]!.click())
    act(() => { host.dispatchEvent(new Event('varia-dismiss-output')) })
    expect(host.querySelector('aside')).toBeNull()
  })

  it('returns focus when Close removes the panel, without taking it from another control', async () => {
    render()
    const open = () => act(() => host.querySelectorAll('button')[1]!.click())
    open()
    render(false)
    await Promise.resolve()
    expect(document.activeElement).toBe(host.querySelector('button'))
    render()
    open()
    render(false)
    const sibling = host.querySelectorAll('button')[1]!
    sibling.focus()
    await Promise.resolve()
    expect(document.activeElement).toBe(sibling)
  })

  it.each(['menu-layer', 'quick-input', 'title-bar-menus'])('stays mounted while the focus is in %s, whose commands act on the panel as it was', surface => {
    render()
    act(() => host.querySelector('button')!.click())
    const target = host.querySelector('aside')!
    const menu = document.createElement('div')
    menu.className = surface
    const item = document.createElement('button')
    menu.append(item)
    document.body.append(menu)
    try {
      act(() => item.focus())
      act(() => { item.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true })) })
      expect(target.isConnected).toBe(true)
      menu.className = ''
      act(() => { item.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true })) })
      expect(target.isConnected).toBe(false)
    } finally {
      menu.remove()
    }
  })

  it('stays open while the popover of a chip in its panel is used, and not for another popover', () => {
    render()
    act(() => host.querySelector('button')!.click())
    const chip = document.createElement('button'), popover = document.createElement('div'), action = document.createElement('button')
    chip.setAttribute('aria-controls', 'its-popover')
    popover.id = 'its-popover'
    popover.className = 'state-chip-popover'
    popover.append(action)
    host.querySelector('aside')!.append(chip)
    document.body.append(popover)
    const press = () => act(() => { action.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true })) })
    try {
      press()
      expect(host.querySelector('aside')).not.toBeNull()
      popover.id = 'another-popover'
      press()
      expect(host.querySelector('aside')).toBeNull()
    } finally { popover.remove() }
  })

  it('opens only for a local preview request and lets the panel consume its buffered cell', () => {
    render(false)
    const cell = { tabId: 'q', entry: 'e1', row: 1, column: 2 }
    act(() => cellPreviewRequests.request(cell))
    render()
    expect(host.querySelector('aside')?.textContent).toBe('Preview')
    expect(cellPreviewRequests.take('q')).toEqual(cell)
    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(host.querySelector('aside')).toBeNull()
    act(() => cellPreviewRequests.request({ ...cell, tabId: 'other' }))
    expect(host.querySelector('aside')).toBeNull()
    act(() => cellPreviewRequests.request(cell))
    expect(host.querySelector('aside')?.textContent).toBe('Preview')
    expect(cellPreviewRequests.take('q')).toEqual(cell)
    render(false)
    render()
    expect(host.querySelector('aside')).toBeNull()
  })
})
