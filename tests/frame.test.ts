import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextFrame } from '../src/renderer/src/core/frame'
import { windows } from '../src/renderer/src/core/windows'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('nextFrame', () => {
  it('runs on whichever registered workbench window draws first', () => {
    vi.useFakeTimers()
    const mainCallbacks: (() => void)[] = []
    const popoutCallbacks: (() => void)[] = []
    const makeWin = (queue: (() => void)[]) => ({
      closed: false,
      document: { hasFocus: () => false, activeElement: null },
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => queue.push(cb),
      cancelAnimationFrame: vi.fn()
    }) as unknown as Window
    const mainReg = windows.add(makeWin(mainCallbacks))
    const popoutReg = windows.add(makeWin(popoutCallbacks))
    try {
      let runs = 0
      nextFrame(() => runs++)
      expect(mainCallbacks).toHaveLength(1)
      expect(popoutCallbacks).toHaveLength(1)
      // Main is throttled; popout draws first.
      popoutCallbacks[0]!()
      expect(runs).toBe(1)
      vi.advanceTimersByTime(100)
      expect(runs).toBe(1)
    } finally {
      mainReg.dispose()
      popoutReg.dispose()
    }
  })

  it('falls back to 50 ms timeout when frames are throttled and cancels pending animation frames on timeout or cancel', () => {
    vi.useFakeTimers()
    let nextId = 1
    const cancelAnimationFrame = vi.fn()
    const win = {
      closed: false,
      document: { hasFocus: () => false, activeElement: null },
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: () => nextId++,
      cancelAnimationFrame
    } as unknown as Window
    const reg = windows.add(win)
    try {
      let ran = 0
      nextFrame(() => ran++)
      vi.advanceTimersByTime(49)
      expect(ran).toBe(0)
      vi.advanceTimersByTime(1)
      expect(ran).toBe(1)
      expect(cancelAnimationFrame).toHaveBeenCalledWith(1)

      let cancelledRan = 0
      const cancel = nextFrame(() => cancelledRan++)
      cancel()
      expect(cancelAnimationFrame).toHaveBeenCalledWith(2)
      vi.advanceTimersByTime(100)
      expect(cancelledRan).toBe(0)
    } finally {
      reg.dispose()
    }
  })
})
