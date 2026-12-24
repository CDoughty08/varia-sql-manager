import type { DockviewApi } from 'dockview-react'
import { describe, expect, it } from 'vitest'
import { computeReturnLocation } from '../src/renderer/src/dock/dock-chrome'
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
  it('takes a pane back to the workspace\'s edge only from along the whole of it', () => {
    type Box = readonly [x: number, y: number, right: number, bottom: number]
    const box = ([x, y, right, bottom]: Box) => ({ getBoundingClientRect: () => ({ x, y, right, bottom, width: right - x, height: bottom - y }) })
    const from = (id: string, ids: readonly string[], ...groups: readonly { readonly panes: readonly string[]; readonly at: Box }[]) => {
      const panels = groups.flatMap(({ panes, at }) => {
        const group = { element: box(at), panels: [] as unknown[] }
        group.panels = panes.map(pane => ({ id: pane, group, api: { location: { type: 'grid' } } }))
        return group.panels as { id: string }[]
      })
      const api = { panels, getPanel: (pane: string) => panels.find(panel => panel.id === pane) } as unknown as DockviewApi
      const { reference, position, edge } = computeReturnLocation(api, box([0, 0, 1440, 800]) as unknown as HTMLElement, id, ids)!
      return { reference, position, edge }
    }
    const explorer = { panes: ['explorer'], at: [0, 0, 278, 800] as Box }, editor = { panes: ['editor'], at: [278, 0, 1108, 800] as Box }, properties = { panes: ['properties'], at: [1108, 0, 1440, 800] as Box }
    expect(from('explorer', ['explorer'], explorer, editor, properties)).toEqual({ reference: 'editor', position: 'left', edge: true })
    expect(from('properties', ['properties'], explorer, editor, properties)).toEqual({ reference: 'editor', position: 'right', edge: true })
    // Between two others it is as tall as the workspace, but on no side of it: at the edge it would change places.
    expect(from('editor', ['editor'], explorer, editor, properties).edge).toBe(false)
    // At the edge, but only part of the way along it.
    const lower = { panes: ['search'], at: [0, 500, 278, 800] as Box }
    expect(from('search', ['search'], { panes: ['explorer'], at: [0, 0, 278, 500] }, lower, { panes: ['editor'], at: [278, 0, 1440, 800] })).toEqual({ reference: expect.any(String), position: expect.any(String), edge: false })
    // Alone it has nothing to go back beside; tabbed, it goes back among its tabs, unless they leave with it.
    expect(from('explorer', ['explorer'], { panes: ['explorer'], at: [0, 0, 1440, 800] }).reference).toBeUndefined()
    const both = { panes: ['explorer', 'results'], at: [0, 0, 278, 800] as Box }
    expect(from('explorer', ['explorer'], both, editor)).toMatchObject({ reference: 'results', position: 'center' })
    expect(from('explorer', ['explorer', 'results'], both, editor)).toMatchObject({ reference: 'editor', position: 'left' })
  })
  it('knows which way each side splits', () => {
    expect(['left', 'right', 'above', 'below', 'top', 'bottom', 'within', undefined].map(dockAxis)).toEqual(['width', 'width', 'height', 'height', 'height', 'height', undefined, undefined])
  })
})
