import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KeptLength } from '../src/renderer/src/popouts/kept-length'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('keeps the length a window opened with through its frame, rounding and a zoom, and takes the user\'s change', () => {
  const kept = new KeptLength(960, 960, 16, 24)
  expect(kept.read(966, 966)).toBe(960)
  vi.advanceTimersByTime(500)
  // Still settling: main sets the size again.
  expect(kept.read(960, 960)).toBe(960)
  vi.advanceTimersByTime(1000)
  // A zoom changes only what is measured; a move between displays rounds by a pixel or two.
  expect(kept.read(960, 800)).toBe(960)
  expect(kept.read(962, 802)).toBe(960)
  expect(kept.changed).toBe(false)
  expect(kept.read(970, 808)).toBe(808)
  expect(kept.changed).toBe(true)
  // A zoom after the resize leaves the new length alone.
  expect(kept.read(970, 970)).toBe(808)
})

it('takes what the window reports when the OS opened it at another length', () => {
  const kept = new KeptLength(960, 960, 16, 24)
  expect(kept.read(1400, 1400)).toBe(1400)
  // The OS settles on what was asked for after all.
  expect(kept.read(968, 960)).toBe(960)
  vi.advanceTimersByTime(1000)
  expect(kept.read(968, 960)).toBe(960)
})
