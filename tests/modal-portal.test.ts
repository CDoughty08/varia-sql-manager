// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import ModalPortal from '../src/renderer/src/kit/ModalPortal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { document.body.replaceChildren() })

const dialog = () => createElement('div', { className: 'modal-backdrop' }, createElement('div', { role: 'dialog', 'aria-modal': 'true' }, createElement('input')))

describe('ModalPortal', () => {
  it('shows the dialog outside the pane that opened it, and leaves nothing behind', async () => {
    const pane = document.createElement('div')
    document.body.append(pane)
    const root = createRoot(pane)
    const onOpen = vi.fn(() => { document.querySelector('input')?.focus() })
    await act(async () => { root.render(createElement(ModalPortal, { onOpen, children: dialog() })) })
    expect(pane.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('body > .modal-portal > .modal-backdrop')).not.toBeNull()
    expect(onOpen).toHaveBeenCalledOnce()
    expect(document.activeElement?.tagName).toBe('INPUT')
    await act(async () => { root.unmount() })
    expect(document.querySelector('.modal-portal')).toBeNull()
  })

  it('uses its own window, and moves to the main one with its input when that window closes', async () => {
    const popout = document.implementation.createHTMLDocument('')
    const view = Object.assign(new EventTarget(), { HTMLIFrameElement })
    Object.defineProperty(popout, 'defaultView', { configurable: true, value: view })
    const pane = popout.createElement('div')
    popout.body.append(pane)
    const root = createRoot(pane)
    await act(async () => { root.render(createElement(ModalPortal, { children: dialog() })) })
    const input = popout.querySelector('input')!
    expect(document.querySelector('.modal-portal')).toBeNull()
    input.value = 'typed'
    await act(async () => { view.dispatchEvent(new Event('pagehide')) })
    expect(document.querySelector<HTMLInputElement>('.modal-portal input')?.value).toBe('typed')
    await act(async () => { root.unmount() })
    expect(document.querySelector('.modal-portal')).toBeNull()
  })

  it('goes inert under a dialog opened over it', () => {
    document.body.innerHTML = '<div class="app"><button></button></div><div class="modal-portal"><div role="dialog" aria-modal="true"></div></div><div class="modal-backdrop"><div role="dialog" aria-modal="true"></div></div>'
    const guard = guardModals(document)
    expect(document.querySelector('.modal-portal')!.hasAttribute('inert')).toBe(true)
    expect(document.body.lastElementChild!.hasAttribute('inert')).toBe(false)
    guard.dispose()
  })
})
