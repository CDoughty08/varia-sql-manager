import { describe, expect, it } from 'vitest'
import { inSafeTriangle, menuMargin as m, placeMenu, placeScrollingMenu, type Rect } from '../src/renderer/src/menus/geometry'

const small = { width: 220, height: 300 }
const viewports = [{ width: 1024, height: 700 }, { width: 1600, height: 1000 }]
const rect = (left: number, top: number, width: number, height: number): Rect => ({ left, top, right: left + width, bottom: top + height })
const inside = (placement: { x: number; y: number; maxHeight: number }, size: { width: number; height: number }, viewport: { width: number; height: number }) =>
  placement.x >= m && placement.y >= m && placement.x + size.width <= viewport.width - m && placement.y + Math.min(size.height, placement.maxHeight) <= viewport.height - m

describe('menu placement', () => {
  it('shifts a keyboard menu over the caret only when that fits every command', () => {
    const viewport = { width: 1440, height: 900 }, size = { width: 355, height: 623 }
    const anchor = { kind: 'below', rect: rect(100, 294, 1, 18), caret: true } as const
    expect(placeScrollingMenu(anchor, size, viewport, undefined, () => { throw new Error('unexpected scroll') }))
      .toEqual({ x: 100, y: 273, maxHeight: 623 })
    expect(placeMenu({ ...anchor, caret: false }, size, viewport)).toMatchObject({ y: 312, maxHeight: 584 })
    expect(placeMenu(anchor, small, viewport).y).toBe(312)
    expect(placeMenu({ ...anchor, rect: rect(100, 700, 1, 18) }, size, viewport).y).toBe(77)
    const controls = rect(1296, 0, 144, 39)
    const right = { ...anchor, rect: rect(1400, 294, 1, 18) }, tall = { ...size, height: 870 }
    expect(placeMenu(right, tall, viewport, controls)).toEqual({ x: 941, y: 26, maxHeight: 870 })
    expect(placeMenu(right, tall, viewport, { ...controls, left: 340 }))
      .toMatchObject({ y: 312, maxHeight: 584 })
  })
  it('keeps a flipped query menu above the press after moving clear of the window buttons', () => {
    const viewport = { width: 1024, height: 700 }, avoid = rect(880, 0, 144, 39)
    const press = { kind: 'point', x: 980, y: 656 } as const
    const size = { width: 365, height: 625 }
    const widthAt = () => size.width + 15
    // Whole beside the buttons, so no command is cut off; still above the press.
    const placed = placeScrollingMenu(press, size, viewport, avoid, widthAt)
    expect(placed).toMatchObject({ x: avoid.left - size.width, y: press.y - size.height })
    expect(placed.maxHeight).toBeGreaterThanOrEqual(size.height)
    // One that fits below the buttons too stays at the press.
    expect(placeScrollingMenu(press, { width: 365, height: 600 }, viewport, avoid, widthAt)).toMatchObject({ x: press.x - 365, y: press.y - 600 })
    // Without room beside them it scrolls below them.
    const wide = rect(300, 0, 724, 39), scrolled = placeScrollingMenu(press, size, viewport, wide, widthAt)
    expect(scrolled.y).toBe(wide.bottom + m)
    expect(scrolled.y + scrolled.maxHeight).toBe(press.y)
    expect(scrolled.x + size.width + 15).toBe(press.x)
  })

  it('places a menu that scrolls by its width with the scroll bar, so one aligned right of a cell still ends at its edge', () => {
    // A tall menu below a cell near the right edge of a short window: it fits neither below nor above, so it scrolls.
    const viewport = { width: 1024, height: 700 }, size = { width: 260, height: 640 }, cell = rect(880, 300, 120, 24), bar = 15
    const widthAt = (maxHeight: number) => maxHeight < size.height ? size.width + bar : size.width
    const placed = placeScrollingMenu({ kind: 'below', rect: cell }, size, viewport, undefined, widthAt)
    expect(placed.maxHeight).toBeLessThan(size.height)
    expect(placed.x + size.width + bar).toBe(cell.right)
    // Placed by its width without the bar, it would end the bar's width past the cell.
    expect(placeMenu({ kind: 'below', rect: cell }, size, viewport).x + size.width + bar).toBe(cell.right + bar)
    // A menu that fits is not measured again.
    const fits = { width: 260, height: 200 }
    expect(placeScrollingMenu({ kind: 'below', rect: cell }, fits, viewport, undefined, () => { throw new Error('measured') })).toEqual(placeMenu({ kind: 'below', rect: cell }, fits, viewport))
  })
  it.each(viewports)('opens at the pointer, flipping and clamping into a $width×$height viewport', viewport => {
    const { width: vw, height: vh } = viewport
    expect(placeMenu({ kind: 'point', x: 100, y: 120 }, small, viewport)).toEqual({ x: 100, y: 120, maxHeight: vh - m - 120 })
    // Near the bottom-right corner it opens up and to the left of the pointer.
    const corner = placeMenu({ kind: 'point', x: vw - 5, y: vh - 5 }, small, viewport)
    expect(corner).toMatchObject({ x: vw - 5 - small.width, y: vh - 5 - small.height })
    expect(inside(corner, small, viewport)).toBe(true)
    // Too tall to open above or below the pointer: as low as it fits.
    const tall = { width: 220, height: vh - 100 }
    expect(placeMenu({ kind: 'point', x: 10, y: 300 }, tall, viewport)).toMatchObject({ y: vh - m - tall.height })
    // Taller than the viewport: from the top margin, scrolling.
    expect(placeMenu({ kind: 'point', x: 10, y: 300 }, { width: 220, height: vh + 50 }, viewport)).toEqual({ x: 10, y: m, maxHeight: vh - 2 * m })
    // Wider than the space left of the pointer: floored at the margin.
    expect(placeMenu({ kind: 'point', x: 100, y: 10 }, { width: vw - 50, height: 100 }, viewport).x).toBe(m)
    expect(placeMenu({ kind: 'point', x: 0, y: 0 }, small, viewport)).toMatchObject({ x: m, y: 0 })
  })
  it.each(viewports)('opens below an anchor, flipping above or limiting its height in a $width×$height viewport', viewport => {
    const { width: vw, height: vh } = viewport
    const button = rect(40, 0, 50, 34)
    expect(placeMenu({ kind: 'below', rect: button }, small, viewport)).toEqual({ x: 40, y: 34, maxHeight: vh - m - 34 })
    // At the right edge it aligns its right side with the anchor's.
    expect(placeMenu({ kind: 'below', rect: rect(vw - 60, 100, 50, 20) }, small, viewport)).toMatchObject({ x: vw - 10 - small.width, y: 120 })
    // No room below but room above: flipped.
    expect(placeMenu({ kind: 'below', rect: rect(200, vh - 40, 100, 24) }, small, viewport)).toMatchObject({ y: vh - 40 - small.height })
    // Room on neither side: the larger one, scrolling.
    const tall = { width: 220, height: vh }
    expect(placeMenu({ kind: 'below', rect: rect(200, 100, 100, 24) }, tall, viewport)).toEqual({ x: 200, y: 124, maxHeight: vh - m - 124 })
    expect(placeMenu({ kind: 'below', rect: rect(200, vh - 100, 100, 24) }, tall, viewport)).toEqual({ x: 200, y: m, maxHeight: vh - 100 - m })
  })
  it.each(viewports)('opens a submenu beside its parent item in a $width×$height viewport', viewport => {
    const { width: vw, height: vh } = viewport
    const parent = { left: 100, right: 320, top: 200, bottom: 224 }
    expect(placeMenu({ kind: 'right', rect: parent }, small, viewport)).toEqual({ x: 318, y: 196, maxHeight: vh - m - 196 })
    // No room on the right: on the left, overlapping the parent by 2 px.
    const nearRight = { left: vw - 230, right: vw - 10, top: 200, bottom: 224 }
    expect(placeMenu({ kind: 'right', rect: nearRight }, small, viewport).x).toBe(vw - 230 - small.width + 2)
    // No room on either side: at the margin, over the parent.
    expect(placeMenu({ kind: 'right', rect: { left: 10, right: vw - 10, top: 200, bottom: 224 } }, small, viewport).x).toBe(m)
    // Near the bottom it moves up to fit.
    const low = placeMenu({ kind: 'right', rect: { ...parent, top: vh - 30, bottom: vh - 6 } }, small, viewport)
    expect(low.y).toBe(vh - m - small.height)
    expect(inside(low, small, viewport)).toBe(true)
  })
  it('stays clear of the window controls', () => {
    const viewport = { width: 1024, height: 700 }, avoid = rect(880, 0, 144, 34)
    expect(placeMenu({ kind: 'point', x: 900, y: 10 }, small, viewport, avoid)).toMatchObject({ x: 900 - small.width, y: 34 + m })
    expect(placeMenu({ kind: 'point', x: 300, y: 10 }, small, viewport, avoid)).toMatchObject({ x: 300, y: 10 })
    expect(placeMenu({ kind: 'point', x: 900, y: 10 }, { width: 100, height: 800 }, viewport, avoid)).toEqual({ x: 900, y: 34 + m, maxHeight: 700 - m - 34 - m })
    // A tall below-anchored menu under the window controls accounts for avoid when choosing above vs below and capping height,
    // so it stays flush with the cell and never covers the cell or the window controls.
    const tall = { width: 260, height: 600 }, cell = rect(760, 355, 140, 24)
    const placedBelow = placeMenu({ kind: 'below', rect: cell }, tall, viewport, avoid)
    expect(placedBelow).toEqual({ x: 760, y: cell.bottom, maxHeight: viewport.height - m - cell.bottom })
    const lowerCell = rect(760, 420, 140, 24)
    const placedAbove = placeMenu({ kind: 'below', rect: lowerCell }, tall, viewport, avoid)
    expect(placedAbove).toEqual({ x: 760, y: avoid.bottom + m, maxHeight: lowerCell.top - (avoid.bottom + m) })
    expect(placedAbove.y + placedAbove.maxHeight).toBe(lowerCell.top)
  })
})

describe('safe triangle', () => {
  const submenu = rect(300, 100, 200, 300)
  it('holds points between the exit point and the submenu\'s near edge', () => {
    const exit = { x: 250, y: 150 }
    expect(inSafeTriangle({ x: 280, y: 200 }, exit, submenu, 'right')).toBe(true)
    expect(inSafeTriangle({ x: 299, y: 390 }, exit, submenu, 'right')).toBe(true)
    expect(inSafeTriangle({ x: 300, y: 98 }, exit, submenu, 'right')).toBe(true)
    expect(inSafeTriangle({ x: 252, y: 150 }, exit, submenu, 'right')).toBe(true)
    // Moving straight down along the parent menu leaves it.
    expect(inSafeTriangle({ x: 250, y: 200 }, exit, submenu, 'right')).toBe(false)
    expect(inSafeTriangle({ x: 280, y: 90 }, exit, submenu, 'right')).toBe(false)
    expect(inSafeTriangle({ x: 240, y: 150 }, exit, submenu, 'right')).toBe(false)
  })
  it('works for a submenu on the left and allows 4 px of tolerance', () => {
    const left = rect(0, 100, 200, 300), exit = { x: 260, y: 150 }
    expect(inSafeTriangle({ x: 220, y: 200 }, exit, left, 'left')).toBe(true)
    expect(inSafeTriangle({ x: 263, y: 150 }, exit, left, 'left')).toBe(true)
    expect(inSafeTriangle({ x: 265, y: 150 }, exit, left, 'left')).toBe(false)
    expect(inSafeTriangle({ x: 220, y: 200 }, exit, left, 'right')).toBe(false)
  })
  it('is empty when degenerate: an exit point on or past the near edge, or a pointer past it', () => {
    expect(inSafeTriangle({ x: 300, y: 150 }, { x: 300, y: 150 }, submenu, 'right')).toBe(false)
    expect(inSafeTriangle({ x: 320, y: 150 }, { x: 310, y: 150 }, submenu, 'right')).toBe(false)
    expect(inSafeTriangle({ x: 301, y: 150 }, { x: 250, y: 150 }, submenu, 'right')).toBe(false)
    expect(inSafeTriangle({ x: 280, y: 200 }, { x: 250, y: 150 }, rect(300, 100, 200, 0), 'right')).toBe(false)
  })
})
