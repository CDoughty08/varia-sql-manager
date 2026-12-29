import { describe, expect, it, vi } from 'vitest'
import { DockPopoutManager, type DockPopoutManagerConfig, type DockPopoutRecord } from '../src/renderer/src/dock/DockPopoutManager'
import { measureWindowBounds } from '../src/renderer/src/editor-groups/popout-window-host'
import type { EditorPopoutRecord } from '../src/renderer/src/editor-groups/tab-document-host'

const view = (innerWidth: number, innerHeight: number, screenX = 100, screenY = 80) => ({ closed: false, innerWidth, innerHeight, screenX, screenY, screen: { availTop: 0 } })
const asked = { x: 100, y: 80, width: 700, height: 480 }

describe('the size remembered for a window of its own', () => {
  it('is the one it was opened at while only rounding tells them apart, so it does not grow at each start', () => {
    vi.stubGlobal('window', { varia: undefined })
    try {
      const query = (window: ReturnType<typeof view>) => measureWindowBounds({ window, bounds: asked, asked } as unknown as EditorPopoutRecord)
      const manager = new DockPopoutManager({} as DockPopoutManagerConfig<string, string>)
      const panel = (window: ReturnType<typeof view>) => manager.windowBounds({ window, bounds: asked } as unknown as DockPopoutRecord<string>)
      for (const measure of [query, panel]) {
        // 125 % display scaling opens it two pixels higher.
        expect(measure(view(700, 482))).toEqual(asked)
        // Moved, and resized by the user in one direction.
        expect(measure(view(840, 481, 300, 200))).toEqual({ x: 300, y: 200, width: 840, height: 480 })
        expect(measure(view(690, 520))).toEqual({ ...asked, width: 690, height: 520 })
      }
    } finally { vi.unstubAllGlobals() }
  })
})
