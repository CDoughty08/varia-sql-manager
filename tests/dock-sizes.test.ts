import { describe, expect, it } from 'vitest'
import { dockAxis, lineSizes, sizeNow } from '../src/renderer/src/dock/dock-sizes'

/** Sets sizes as Dockview does: the panes beside the one resized keep theirs, and the last one takes the difference. */
function settle(line: readonly { readonly pane: string; readonly size: number }[], sets: readonly (readonly [string, number])[]): Record<string, number> {
  const sizes = line.map(item => item.size), total = sizes.reduce((sum, size) => sum + size, 0)
  for (const [pane, size] of sets) {
    sizes[line.findIndex(item => item.pane === pane)] = size
    sizes[sizes.length - 1] = 0
    sizes[sizes.length - 1] = total - sizes.reduce((sum, value) => sum + value, 0)
  }
  return Object.fromEntries(line.map((item, index) => [item.pane, sizes[index]!]))
}

describe('dock pane sizes', () => {
  it('gives a reopened pane its size, the others theirs, and the largest the rest, wherever each is in the line', () => {
    const wanted = new Map([['explorer', 278], ['editor', 1162], ['properties', 332]])
    // Dockview shares the line out evenly when a pane joins it.
    const line = (...panes: string[]) => panes.map(pane => ({ pane, size: 1440 / panes.length }))
    for (const panes of [['explorer', 'editor', 'properties'], ['properties', 'explorer', 'editor'], ['editor', 'explorer', 'properties']])
      expect(settle(line(...panes), lineSizes(line(...panes), wanted, 'editor')), panes.join()).toEqual({ explorer: 278, editor: 830, properties: 332 })
  })
  it('keeps the size a pane has when nothing else is asked for', () => {
    const line = [{ pane: 'editor', size: 900 }, { pane: 'explorer', size: 540 }]
    expect(settle(line, lineSizes(line, new Map([['editor', 1162]]), 'editor'))).toEqual({ editor: 900, explorer: 540 })
  })
  it('restores a small pane at its size and one that had most of the dock with the room it has now', () => {
    expect(sizeNow({ size: 278, total: 1440 }, 1000)).toBe(278)
    expect(sizeNow({ size: 1162, total: 1440 }, 1000)).toBe(722)
  })
  it('knows which way each side splits', () => {
    expect(['left', 'right', 'above', 'below', 'top', 'bottom', 'within', undefined].map(dockAxis)).toEqual(['width', 'width', 'height', 'height', 'height', 'height', undefined, undefined])
  })
})
