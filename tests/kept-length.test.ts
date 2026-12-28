import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KeptLength, KeptSize } from '../src/renderer/src/popouts/kept-length'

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

it('measures both sides again once one is resized at another zoom, and only then', () => {
  const kept = new KeptSize(new KeptLength(960, 960, 16, 24), new KeptLength(700, 700, 16, 24), 1)
  const at = (width: number, height: number, zoom: number) => kept.read({ width, height }, { width: Math.round(width / zoom), height: Math.round(height / zoom) }, zoom)
  expect(at(966, 706, 1)).toEqual({ width: 960, height: 700 })
  vi.advanceTimersByTime(1100)
  // At the same zoom the other side stays as it opened, without display scaling's pixels.
  expect(at(1000, 706, 1)).toEqual({ width: 1000, height: 700 })
  expect(at(1000, 706, 1.25)).toEqual({ width: 1000, height: 700 })
  expect(at(1000, 800, 1.25)).toEqual({ width: 800, height: 640 })
  expect(at(1000, 800, 1)).toEqual({ width: 800, height: 640 })
})
