import { describe, expect, it, vi } from 'vitest'
import { requestFrame, watchModals, WindowRegistry } from '../src/renderer/src/core/windows'

function fakeWindow() {
  const listeners = new Set<() => void>()
  let focused = false
  const target = {
    closed: false,
    document: { hasFocus: () => focused, activeElement: null },
    addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) }
  }
  return { window: target as unknown as Window, focus(value: boolean) { focused = value; if (value) for (const listener of listeners) listener() }, close() { target.closed = true } }
}

describe('WindowRegistry', () => {
  it('versions user input across windows without treating focus or content adoption as input', () => {
    const registry = new WindowRegistry(undefined)
    const input = new EventTarget()
    const view = { closed: false, addEventListener: (type: string, listener: EventListener) => input.addEventListener(type, listener),
      removeEventListener: (type: string, listener: EventListener) => input.removeEventListener(type, listener) }
    const tracked = registry.add(view as unknown as Window)
    const seen: { target: Window; type?: string }[] = []
    const sub = registry.onDidInput((target, event) => { seen.push({ target, type: event?.type }) })
    expect(registry.inputRevision).toBe(0)
    input.dispatchEvent(new Event('focus'))
    registry.adopted()
    expect(registry.inputRevision).toBe(0)
    expect(seen).toEqual([])
    input.dispatchEvent(new Event('pointerdown'))
    input.dispatchEvent(new Event('keydown'))
    expect(registry.inputRevision).toBe(2)
    expect(seen).toEqual([{ target: view as unknown as Window, type: 'pointerdown' }, { target: view as unknown as Window, type: 'keydown' }])
    sub.dispose()
    input.dispatchEvent(new Event('pointerdown'))
    expect(seen).toHaveLength(2)
    tracked.dispose()
    input.dispatchEvent(new Event('keydown'))
    expect(registry.inputRevision).toBe(3)
  })
  it('isolates throwing onDidInput listeners and skips listeners disposed during dispatch', () => {
    const registry = new WindowRegistry(undefined)
    const input = new EventTarget()
    const view = { closed: false, addEventListener: (type: string, listener: EventListener) => input.addEventListener(type, listener),
      removeEventListener: (type: string, listener: EventListener) => input.removeEventListener(type, listener) } as unknown as Window
    const tracked = registry.add(view)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const calls: string[] = []
    let disposedSub: { dispose(): void } | undefined
    const first = registry.onDidInput(() => {
      calls.push('first')
      disposedSub?.dispose()
      throw new Error('listener boom')
    })
    disposedSub = registry.onDidInput(() => { calls.push('disposed') })
    const last = registry.onDidInput(() => { calls.push('last') })
    try {
      input.dispatchEvent(new Event('pointerdown'))
      expect(calls).toEqual(['first', 'last'])
      expect(errSpy).toHaveBeenCalled()
    } finally {
      first.dispose()
      disposedSub.dispose()
      last.dispose()
      tracked.dispose()
      errSpy.mockRestore()
    }
  })
  it('answers the window the user works in: a focused popout, the popout focused last while the main window has no focus, else main', () => {
    const main = fakeWindow(), popout = fakeWindow(), other = fakeWindow()
    const registry = new WindowRegistry(main.window)
    const forget = registry.add(popout.window)
    registry.add(other.window)
    expect(registry.active()).toBe(main.window)
    popout.focus(true)
    expect(registry.active()).toBe(popout.window)
    expect(registry.activeDocument()).toBe(popout.window.document)
    // The OS took focus away (a native dialog, another app): popout keys and menus still belong to it.
    popout.focus(false)
    expect(registry.active()).toBe(popout.window)
    other.focus(true)
    expect(registry.active()).toBe(other.window)
    other.focus(false)
    other.close()
    expect(registry.active()).toBe(main.window)
    expect(registry.all()).toEqual([main.window, popout.window])
    popout.focus(true); popout.focus(false)
    forget.dispose()
    expect([registry.active(), registry.has(popout.window)]).toEqual([main.window, false])
  })
  it('tells of the focus coming back to any of its windows, and no longer once the listener or the window is gone', () => {
    const main = fakeWindow(), popout = fakeWindow(), registry = new WindowRegistry(main.window), forget = registry.add(popout.window), focused = vi.fn()
    const sub = registry.onDidFocus(focused)
    popout.focus(true); popout.focus(false); popout.focus(true)
    expect(focused).toHaveBeenCalledTimes(2)
    main.focus(true)
    expect(focused).toHaveBeenCalledTimes(3)
    forget.dispose()
    popout.focus(true)
    sub.dispose()
    main.focus(true)
    expect(focused).toHaveBeenCalledTimes(3)
  })
  it('limits Monaco dispatch to the input owner across simultaneous focus, native menus, moves and close', () => {
    const registry = new WindowRegistry(undefined)
    const editor = () => {
      let focused = true
      const input = new EventTarget()
      const view = {
        closed: false, document: { hasFocus: () => focused },
        addEventListener: (type: string, listener: EventListener) => input.addEventListener(type, listener),
        removeEventListener: (type: string, listener: EventListener) => input.removeEventListener(type, listener),
        dispatchEvent: (event: Event) => input.dispatchEvent(event)
      } as unknown as Window
      const node = { ownerDocument: view.document }
      return { view, node, focus: (value: boolean) => { focused = value }, widget: { getContainerDomNode: () => node } }
    }
    const sql = editor(), child = editor()
    registry.add(sql.view, { workspace: 'sql', popoutKind: 'editor' })
    const childRegistration = registry.add(child.view, { workspace: 'ssis', popoutKind: 'editor' })
    const editors = [sql.widget, child.widget]
    const picked = () => registry.editorsForInput(editors)
    sql.view.dispatchEvent(new Event('pointerdown'))
    expect(picked()).toEqual([sql.widget])
    child.view.dispatchEvent(new Event('keydown'))
    expect(picked()).toEqual([child.widget])
    child.focus(false) // Only SQL reports focus now.
    expect(picked()).toEqual([sql.widget])
    sql.focus(false) // Native menu: retain the last input window.
    expect(picked()).toEqual([child.widget])
    sql.focus(true)
    child.focus(true)
    child.node.ownerDocument = sql.view.document
    expect(picked()).toEqual([])
    childRegistration.dispose()
    child.view.dispatchEvent(new Event('keydown'))
    expect(picked()).toEqual(editors)
    expect(registry.inputRevision).toBe(2)
  })
  it('tells observers when content moves between windows', () => {
    const registry = new WindowRegistry(undefined)
    let moves = 0
    const listener = registry.onDidAdopt(() => moves++)
    registry.adopted()
    listener.dispose()
    registry.adopted()
    expect(moves).toBe(1)
  })
  it('runs a frame callback once, on whichever window draws first', () => {
    const frames = new Map<object, (() => void)[]>(), cancelled: number[] = []
    const framed = () => {
      const target = fakeWindow().window as unknown as Record<string, unknown>
      const queue: (() => void)[] = []
      frames.set(target, queue)
      target.requestAnimationFrame = (callback: () => void) => queue.push(callback)
      target.cancelAnimationFrame = (handle: number) => { cancelled.push(handle) }
      return target as unknown as Window
    }
    // A minimized main window draws no frames; the popout does.
    const main = framed(), popout = framed()
    const registry = new WindowRegistry(main)
    registry.add(popout)
    let runs = 0
    requestFrame(() => runs++, registry)
    frames.get(popout)![0]()
    // The other windows' requests are cancelled (the one that ran has nothing left to cancel).
    expect([runs, cancelled.length]).toEqual([1, 2])
    frames.get(main)![0]()
    expect(runs).toBe(1)
  })
})

describe('watchModals', () => {
  it('calls back when a dialog opens, and looks for one only when elements come or go outside the editor', () => {
    let callback: (records: unknown[]) => void = () => {}
    let modal = false, queries = 0, opened = 0
    class Observer { constructor(listener: (records: unknown[]) => void) { callback = listener } observe() {} disconnect() {} }
    const doc = { body: {}, defaultView: { MutationObserver: Observer }, querySelector: () => { queries++; return modal ? {} : null } }
    const watch = watchModals(doc as unknown as Document, () => { opened++ })
    const element = { nodeType: 1 }, text = { nodeType: 3 }
    const editor = { closest: (selector: string) => selector.includes('.monaco-editor') ? {} : null }, pane = { closest: () => null }
    queries = 0
    callback([{ type: 'childList', target: editor, addedNodes: [element], removedNodes: [] }, { type: 'childList', target: pane, addedNodes: [text], removedNodes: [] }])
    expect(queries).toBe(0)
    modal = true
    callback([{ type: 'childList', target: pane, addedNodes: [element], removedNodes: [] }])
    expect([queries, opened]).toEqual([1, 1])
    callback([{ type: 'attributes', target: pane, addedNodes: [], removedNodes: [] }])
    expect([queries, opened]).toEqual([2, 1])
    modal = false
    callback([{ type: 'childList', target: pane, addedNodes: [], removedNodes: [element] }])
    modal = true
    callback([{ type: 'attributes', target: pane, addedNodes: [], removedNodes: [] }])
    expect(opened).toBe(2)
    watch.dispose()
  })
})
