// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerMonacoWindow } from '../src/renderer/src/core/monaco-windows'

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('monaco-editor/base/browser/dom.js')
  vi.doUnmock('monaco-editor/base/browser/window.js')
})

describe('registerMonacoWindow', () => {
  it('returns a safe no-op disposable in unpatched happy-dom Vitest runs', () => {
    const child = { addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window
    const registration = registerMonacoWindow(child)
    expect(() => registration.dispose()).not.toThrow()
  })

  it('calls ensureCodeWindow with sequential IDs >= 2 and delegates to registerWindow when patched', async () => {
    const ensured: [Window, number][] = []
    const registered: Window[] = []
    const dispose = vi.fn()
    vi.doMock('monaco-editor/base/browser/window.js', () => ({
      ensureCodeWindow: (target: Window, id: number) => { ensured.push([target, id]) },
      mainWindow: window
    }))
    vi.doMock('monaco-editor/base/browser/dom.js', () => ({
      registerWindow: (target: Window) => { registered.push(target); return { dispose } }
    }))

    const { registerMonacoWindow: registerPatched } = await import('../src/renderer/src/core/monaco-windows')
    const first = { addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window
    const second = { addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => true } } as unknown as Window

    const d1 = registerPatched(first)
    const d2 = registerPatched(second)
    expect(ensured).toEqual([[first, 2], [second, 3]])
    expect(registered).toEqual([first, second])
    d1.dispose()
    d2.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)

    // Main window is already registered by Monaco dom.js and must be ignored.
    registerPatched(window).dispose()
    expect(ensured).toHaveLength(2)

    // A target that already carries a numeric vscodeWindowId keeps its ID without incrementing the counter.
    const existing = { vscodeWindowId: 7, addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window
    const third = { addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window
    registerPatched(existing).dispose()
    registerPatched(third).dispose()
    expect(ensured).toEqual([[first, 2], [second, 3], [existing, 7], [third, 4]])
    expect(registered).toEqual([first, second, existing, third])

    // Invalid target missing document.hasFocus is ignored safely.
    const invalid = { addEventListener: () => {}, removeEventListener: () => {}, document: {} } as unknown as Window
    registerPatched(invalid).dispose()
    expect(ensured).toHaveLength(4)
  })

  it('returns a harmless no-op disposable when target is closed or missing removeEventListener', async () => {
    const ensured: [Window, number][] = []
    const registered: Window[] = []
    vi.doMock('monaco-editor/base/browser/window.js', () => ({
      ensureCodeWindow: (target: Window, id: number) => { ensured.push([target, id]) },
      mainWindow: window
    }))
    vi.doMock('monaco-editor/base/browser/dom.js', () => ({
      registerWindow: (target: Window) => {
        registered.push(target)
        return {
          dispose: () => {
            target.removeEventListener('beforeunload', () => {})
          }
        }
      }
    }))

    const { registerMonacoWindow: registerPatched } = await import('../src/renderer/src/core/monaco-windows')
    const closedWin = { closed: true, addEventListener: () => {}, removeEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window
    const noRemoveWin = { closed: false, addEventListener: () => {}, document: { hasFocus: () => false } } as unknown as Window

    expect(() => registerPatched(closedWin).dispose()).not.toThrow()
    expect(() => registerPatched(noRemoveWin).dispose()).not.toThrow()
    expect(ensured).toEqual([])
    expect(registered).toEqual([])
  })
})
