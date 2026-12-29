import { describe, expect, it } from 'vitest'
import { itemBeside } from '../src/renderer/src/ssis-studio/canvas/canvas-selection'

describe('stepping through the items of an SSIS canvas', () => {
  const item = (id: string, x: number, y: number, parentId: string | null = null) => ({ id, x, y, width: 200, height: 60, parentId })
  // Listed in another order than drawn: Load is in Box, and Last beside it is above Load.
  const items = [item('Last', 600, 120), item('Load', 40, 160, 'Box'), item('Box', 20, 120), item('First', 300, 20), item('Clean', 40, 300, 'Box')]

  it('goes from top to bottom and left to right, through a container before what is beside it', () => {
    const order: string[] = []
    for (let id = itemBeside(items, new Set(), 1); id; id = itemBeside(items, new Set([id]), 1)) order.push(id)
    expect(order).toEqual(['First', 'Box', 'Load', 'Clean', 'Last'])
    const back: string[] = []
    for (let id = itemBeside(items, new Set(), -1); id; id = itemBeside(items, new Set([id]), -1)) back.push(id)
    expect(back).toEqual([...order].reverse())
  })

  it('goes on from the end of a larger selection, and nowhere on an empty canvas', () => {
    expect(itemBeside(items, new Set(['First', 'Load']), 1)).toBe('Clean')
    expect(itemBeside(items, new Set(['Load', 'Clean']), -1)).toBe('Box')
    expect(itemBeside([], new Set(), 1)).toBeUndefined()
  })
})
