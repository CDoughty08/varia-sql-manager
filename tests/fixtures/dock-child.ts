import { vi } from 'vitest'

/** A child window of the page; `fire` runs what listens for an event on it. */
export function childWindow() {
  const page = document.implementation.createHTMLDocument('Popout'), listeners = new Map<string, Set<(event: Event) => void>>()
  const state = { closed: false, front: false }
  const view = {
    document: page, get closed() { return state.closed }, innerWidth: 600, innerHeight: 400, screenX: 100, screenY: 100,
    addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)) },
    removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener) },
    requestAnimationFrame: (callback: FrameRequestCallback) => window.requestAnimationFrame(callback), cancelAnimationFrame: (handle: number) => window.cancelAnimationFrame(handle),
    close: () => { state.closed = true }, focus: vi.fn()
  } as unknown as Window
  Object.defineProperty(page, 'defaultView', { value: view, configurable: true })
  page.hasFocus = () => state.front
  return { view, page, state, fire: (type: string) => { for (const listener of [...listeners.get(type) ?? []]) listener(new Event(type)) } }
}
