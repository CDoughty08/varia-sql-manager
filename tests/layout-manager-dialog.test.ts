// @vitest-environment happy-dom
// Workspace layouts: the keyboard stays on the button that started an action, through it and after it.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LayoutManagerDialog, { type LayoutManagerDialogProps } from '../src/renderer/src/dock/LayoutManagerDialog'
import { deferred } from './fixtures/documents'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

function harness(overrides: Partial<LayoutManagerDialogProps<object>>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const draw = (extra: Partial<LayoutManagerDialogProps<object>> = {}) => act(() => {
    root.render(createElement(LayoutManagerDialog<object>, {
      title: 'Workspace layouts', placeholder: '', saved: [{ id: 'one', name: 'One', layout: {} } as never], initialMode: 'load', onSave: async () => 'one', onLoad: async () => true,
      onDelete: async () => {}, onImport: async () => true, onExport: async () => true, onReset: async () => true, onClose: vi.fn(), ...overrides, ...extra
    }))
  })
  draw()
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.layout-dialog button')].find(item => item.textContent === label)!
  return { draw, button }
}

describe('the layout dialog', () => {
  it('keeps the focus on the button of a running action, which acts once', async () => {
    const pending = deferred<boolean>(), onExport = vi.fn(() => pending.promise), onReset = vi.fn(async () => true), onClose = vi.fn()
    const { button } = harness({ onExport, onReset, onClose }), start = button('Export current layout…')
    start.focus()
    await act(async () => { start.click() })
    expect(start.getAttribute('aria-disabled')).toBe('true')
    expect(start.disabled).toBe(false)
    await act(async () => { start.click(); button('Reset default layout').click(); button('Done').click() })
    expect(onExport).toHaveBeenCalledOnce()
    expect(onReset).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(true) })
    expect(start.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(start)
  })
  it('passes the focus on when a delete leaves its button nothing to delete', async () => {
    const { draw, button } = harness({}), remove = button('Delete')
    remove.focus()
    await act(async () => { remove.click() })
    expect(remove.disabled).toBe(true)
    expect(document.activeElement?.id).toBe('saved-layout')
    draw({ saved: [] })
    expect(document.activeElement?.id).toBe('layout-name')
  })
})
