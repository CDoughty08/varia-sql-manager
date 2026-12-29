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
  it('offers Undo after deleting a saved layout and restores it with its id, name and layout', async () => {
    const entry = { id: 'one', name: 'One', layout: { grid: { root: {} } } as object }
    let list = [entry]
    let redraw: (extra: Partial<LayoutManagerDialogProps<object>>) => void = () => {}
    const onDelete = vi.fn(async (id: string) => {
      const removed = list.find(item => item.id === id)
      list = list.filter(item => item.id !== id)
      redraw({ saved: list })
      return removed
    })
    const onRestore = vi.fn(async (restored: typeof entry) => {
      list = [...list, restored]
      redraw({ saved: list })
    })
    const { draw, button } = harness({ saved: list, onDelete, onRestore })
    redraw = draw
    await act(async () => { button('Delete').click() })
    expect(document.querySelector('.layout-notice')?.textContent).toBe('Saved layout deleted.')
    const undo = button('Undo')
    expect(undo).toBeDefined()
    undo.focus()
    await act(async () => { undo.click() })
    expect(onRestore).toHaveBeenCalledWith(entry, 0)
    expect(document.querySelector('.layout-notice')?.textContent).toBe('Saved layout restored.')
    expect(button('Undo')).toBeUndefined()
    expect(document.querySelector<HTMLSelectElement>('#saved-layout')?.value).toBe('one')
    expect(document.activeElement?.id).toBe('saved-layout')

    // Starting another action clears Undo from the footer.
    await act(async () => { button('Delete').click() })
    expect(button('Undo')).toBeDefined()
    await act(async () => { button('Reset default layout').click() })
    expect(button('Undo')).toBeUndefined()
  })
  it('keeps Undo mounted and focused while an async restore runs or fails', async () => {
    const entry = { id: 'one', name: 'One', layout: { grid: { root: {} } } as object }
    let list = [entry]
    let redraw: (extra: Partial<LayoutManagerDialogProps<object>>) => void = () => {}
    const onDelete = vi.fn(async (id: string) => {
      const removed = list.find(item => item.id === id)
      list = list.filter(item => item.id !== id)
      redraw({ saved: list })
      return removed
    })
    let rejectFirst!: (error: Error) => void
    const first = new Promise<void>((_, reject) => { rejectFirst = reject })
    const second = deferred<void>()
    const onRestore = vi.fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async (restored: typeof entry) => {
        await second.promise
        list = [...list, restored]
        redraw({ saved: list })
      })
    const { draw, button } = harness({ saved: list, onDelete, onRestore })
    redraw = draw

    await act(async () => { button('Delete').click() })
    const undo = button('Undo')
    undo.focus()
    await act(async () => { undo.click() })

    // While pending, Undo stays mounted and focused (aria-disabled), preventing duplicate clicks.
    expect(button('Undo')).toBe(undo)
    expect(undo.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(undo)
    await act(async () => { undo.click() })
    expect(onRestore).toHaveBeenCalledTimes(1)

    // When restore fails, Undo remains mounted and focused so keyboard users can retry without losing focus.
    await act(async () => { rejectFirst(new Error('At most 20 layouts can be saved.')) })
    expect(button('Undo')).toBe(undo)
    expect(undo.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(undo)
    expect(document.querySelector('.layout-error')?.textContent).toBe('At most 20 layouts can be saved.')

    // Retrying succeeds and moves focus to #saved-layout once Undo unmounts.
    await act(async () => { undo.click() })
    expect(document.activeElement).toBe(undo)
    await act(async () => { second.resolve() })
    expect(button('Undo')).toBeUndefined()
    expect(document.activeElement?.id).toBe('saved-layout')
  })
})
