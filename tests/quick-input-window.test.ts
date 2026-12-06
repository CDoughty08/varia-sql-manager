// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { windows } from '../src/renderer/src/core/windows'
import QuickInput from '../src/renderer/src/quickinput/QuickInput'
import { QuickInputService } from '../src/renderer/src/quickinput/QuickInputService'
import { fakeFocus, manualTimers } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeFakePopout(hasFocus: () => boolean) {
  const doc = document.implementation.createHTMLDocument('Popout')
  doc.hasFocus = hasFocus
  const listeners = new Map<string, Set<EventListener>>()
  const win = {
    document: doc,
    closed: false,
    innerWidth: 800,
    innerHeight: 600,
    addEventListener: (type: string, listener: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(listener)
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent: (event: Event) => {
      for (const listener of [...listeners.get(event.type) ?? []]) listener(event)
      return true
    },
    focus: vi.fn()
  } as unknown as Window
  Object.defineProperty(doc, 'defaultView', { value: win, configurable: true })
  return { win, doc }
}

describe('QuickInput across popout and main windows (H55)', () => {
  let root: Root
  let host: HTMLElement
  const cleanups: (() => void)[] = []

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    cleanups.splice(0).forEach(fn => fn())
    vi.restoreAllMocks()
  })

  it('moves QuickInput from a background popout to the main window when re-invoked via anchor or setValue, and dismisses when another Varia window takes focus', async () => {
    let popoutFocused = true
    let mainFocused = false
    vi.spyOn(document, 'hasFocus').mockImplementation(() => mainFocused)
    const popout = makeFakePopout(() => popoutFocused)
    const reg = windows.add(popout.win)
    cleanups.push(() => reg.dispose())

    const focus = fakeFocus('editor')
    const clock = manualTimers()
    const quickInput = new QuickInputService(focus.adapter, clock.timers)
    cleanups.push(() => quickInput.dispose())

    const workbench = { quickInput, platform: 'win32' } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QuickInput) }))
    })

    // 1. Open QuickInput while popout has focus -> portals into popout.document.body.
    await act(async () => {
      quickInput.show({ ariaLabel: 'Command Palette', placeholder: 'Type', noun: 'commands', items: [{ id: 'a', label: 'Alpha' }], onDidAccept: () => {} })
    })
    expect(popout.doc.body.querySelector('.quick-input')).not.toBeNull()
    expect(document.body.querySelector('.quick-input')).toBeNull()

    // 2. Blurring when NO Varia window has focus (Alt+Tab to external OS app) leaves QuickInput open in the popout.
    popoutFocused = false
    mainFocused = false
    const popoutInput = popout.doc.body.querySelector<HTMLInputElement>('.quick-input input')!
    await act(async () => { popoutInput.dispatchEvent(new FocusEvent('blur', { bubbles: false })) })
    expect(quickInput.visible).toBe(true)
    expect(popout.doc.body.querySelector('.quick-input')).not.toBeNull()

    // 3. Re-invoking QuickInput with a main-window anchor while still visible moves the portal into the main window.
    const anchor = document.createElement('button')
    anchor.getBoundingClientRect = () => ({ left: 100, right: 300, bottom: 32, top: 8, width: 200, height: 24, x: 100, y: 8, toJSON: () => ({}) })
    document.body.append(anchor)
    cleanups.push(() => anchor.remove())
    mainFocused = true
    await act(async () => {
      quickInput.show({ ariaLabel: 'Search', placeholder: 'Search', noun: 'items', items: [{ id: 'b', label: 'Beta' }], anchor, onDidAccept: () => {} })
    })
    expect(popout.doc.body.querySelector('.quick-input')).toBeNull()
    expect(document.body.querySelector('.quick-input')).not.toBeNull()

    // 4. Open again in popout, then switch active window to main and call setValue (as F1/Ctrl+Q repeat does) -> moves to main.
    await act(async () => { quickInput.hide('cancel') })
    popoutFocused = true
    mainFocused = false
    await act(async () => {
      quickInput.show({ ariaLabel: 'Command Palette', placeholder: 'Type', noun: 'commands', value: '>', prefix: '>', items: [{ id: 'a', label: 'Alpha' }], onDidAccept: () => {} })
    })
    expect(popout.doc.body.querySelector('.quick-input')).not.toBeNull()
    popoutFocused = false
    mainFocused = true
    await act(async () => { quickInput.setValue('>', 'afterPrefix') })
    expect(popout.doc.body.querySelector('.quick-input')).toBeNull()
    expect(document.body.querySelector('.quick-input')).not.toBeNull()

    // 5. Focusing another workbench window dismisses the picker in the background window.
    await act(async () => { popout.win.dispatchEvent(new Event('focus')) })
    expect(quickInput.visible).toBe(false)
    expect(document.body.querySelector('.quick-input')).toBeNull()
  })

  it('falls back from a closed popout or disconnected anchor to the active workbench document', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const popout = makeFakePopout(() => false)
    ;(popout.win as { closed: boolean }).closed = true
    const closedAnchor = popout.doc.createElement('button')
    closedAnchor.getBoundingClientRect = () => ({ left: 10, right: 110, bottom: 30, top: 6, width: 100, height: 24, x: 10, y: 6, toJSON: () => ({}) })
    popout.doc.body.append(closedAnchor)

    const focus = fakeFocus('editor')
    const clock = manualTimers()
    const quickInput = new QuickInputService(focus.adapter, clock.timers)
    cleanups.push(() => quickInput.dispose())
    const workbench = { quickInput, platform: 'win32' } as unknown as Workbench
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QuickInput) }))
    })

    // Closed popout anchor must NOT portal into the closed popout document; falls back to main document with default CSS placement.
    await act(async () => {
      quickInput.show({ ariaLabel: 'Search', placeholder: 'Search', noun: 'items', items: [{ id: 'a', label: 'Alpha' }], anchor: closedAnchor, onDidAccept: () => {} })
    })
    expect(popout.doc.body.querySelector('.quick-input')).toBeNull()
    const closedFallback = document.body.querySelector<HTMLElement>('.quick-input')!
    expect(closedFallback).not.toBeNull()
    expect(closedFallback.style.top).toBe('')
    expect(closedFallback.style.left).toBe('')

    // Disconnected anchor in an open popout must also fall back to the active document with no inline anchored placement.
    ;(popout.win as { closed: boolean }).closed = false
    closedAnchor.remove()
    await act(async () => { quickInput.hide('cancel') })
    await act(async () => {
      quickInput.show({ ariaLabel: 'Search', placeholder: 'Search', noun: 'items', items: [{ id: 'b', label: 'Beta' }], anchor: closedAnchor, onDidAccept: () => {} })
    })
    expect(popout.doc.body.querySelector('.quick-input')).toBeNull()
    const detachedFallback = document.body.querySelector<HTMLElement>('.quick-input')!
    expect(detachedFallback).not.toBeNull()
    expect(detachedFallback.style.top).toBe('')
    expect(detachedFallback.style.left).toBe('')
  })
})
