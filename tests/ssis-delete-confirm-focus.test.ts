// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'

// The Delete Package / Connection Manager dialog never took focus, so Escape and Tab reached the page behind it.
describe('SSIS delete confirmation focus', () => {
  it('starts on Cancel, closes on Escape and returns focus when it closes', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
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
    await act(async () => { root.render(createElement(DeleteConfirmModal, { kind: 'package', name: 'LoadCustomers', busy: false, onCancel, onConfirm: vi.fn() })) })
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onCancel).toHaveBeenCalledOnce()
    await act(async () => { root.unmount() })
    expect(document.activeElement).toBe(opener)
    document.body.replaceChildren()
  })
})
