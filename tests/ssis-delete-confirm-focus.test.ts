// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The Delete Package / Connection Manager dialog never took focus, so Escape and Tab reached the page behind it.
describe('SSIS delete confirmation focus', () => {
  const proto = HTMLElement.prototype
  const saved = Object.getOwnPropertyDescriptor(proto, 'getClientRects')
  // trapFocus skips controls with no layout box; happy-dom lays nothing out.
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    Object.defineProperty(proto, 'getClientRects', { configurable: true, value: () => [{}] })
  })
  afterEach(() => {
    if (saved) Object.defineProperty(proto, 'getClientRects', saved); else delete (proto as { getClientRects?: unknown }).getClientRects
    document.body.replaceChildren()
  })

  async function open(busy: boolean) {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { DeleteConfirmModal } = await import('../src/renderer/src/ssis-studio/SsisStudioModals')
    const opener = document.createElement('button')
    opener.textContent = 'Delete…'
    document.body.append(opener)
    opener.focus()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const onCancel = vi.fn()
    const render = (value: boolean) => act(async () => { root.render(createElement(DeleteConfirmModal, { kind: 'package', name: 'LoadCustomers', busy: value, onCancel, onConfirm: vi.fn() })) })
    await render(busy)
    const key = (init: KeyboardEventInit) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })) })
    const named = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === name)!
    return { act, opener, onCancel, render, key, named, unmount: () => act(async () => { root.unmount() }) }
  }

  it('starts on Cancel, closes on Escape and returns focus when it closes', async () => {
    const { opener, onCancel, key, unmount } = await open(false)
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    await key({ key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()
    await unmount()
    expect(document.activeElement).toBe(opener)
  })

  it('keeps Tab inside the dialog', async () => {
    const { key, named, unmount } = await open(false)
    named('Delete').focus()
    await key({ key: 'Tab' })
    expect(document.activeElement).toBe(named('Close dialog'))
    await key({ key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(named('Delete'))
    await unmount()
  })

  // Cancel is disabled while SSIS is busy, so focusing it did nothing and focus stayed on the page behind.
  it('holds focus in the dialog while busy, then moves it to Cancel', async () => {
    const { render, unmount } = await open(true)
    expect(document.activeElement?.getAttribute('role')).toBe('dialog')
    await render(false)
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    await unmount()
  })
})
