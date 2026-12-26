import { describe, expect, it } from 'vitest'
import { planCanvasColors } from '../src/renderer/src/plans/presentation'
import { contrast, hexColor } from '../src/shared/theme/color'
import { resolveBuiltin } from '../src/shared/theme/resolve'

describe('plan canvas colours', () => {
  // In Light the input fill and the canvas were both white, so operator cards vanished, mostly at low zoom.
  it.each(['light', 'dark'] as const)('sets operator cards apart from the canvas in %s', variant => {
    const colors = planCanvasColors(resolveBuiltin(variant).colors)
    expect(contrast(hexColor(colors.card), hexColor(colors.background))).toBeGreaterThanOrEqual(1.03)
  })

  it('gives Light cards the hover fill', () => {
    const theme = resolveBuiltin('light').colors
    expect(planCanvasColors(theme).card).toBe(theme['list.hoverBackground'])
  })

  it('keeps the input fill where it already stands out', () => {
    const theme = resolveBuiltin('dark').colors
    expect(planCanvasColors(theme).card).toBe(theme['input.background'])
  })

  // contrast() throws on a translucent background without an opaque surface, which crashed the plan viewer.
  it('accepts a custom theme with a translucent panel', () => {
    const theme = { ...resolveBuiltin('dark').colors, 'panel.background': '#16181dcc' }
    expect(() => planCanvasColors(theme)).not.toThrow()
  })

  // Pixi multiplies a colour's own alpha into the fill, so a translucent card would show the dimmed card beneath.
  it('draws cards opaque when the theme fill is translucent', () => {
    const dark = resolveBuiltin('dark').colors
    const theme = { ...dark, 'input.background': dark['panel.background']!, 'list.hoverBackground': '#ffffff1a' }
    expect(planCanvasColors(theme).card).toMatch(/^#[0-9a-f]{6}$/i)
  })

  // A translucent block is painted twice where it covers part of its neighbor, which looked like a mark on the map.
  it('draws minimap blocks opaque', () => {
    const theme = { ...resolveBuiltin('dark').colors, descriptionForeground: '#aab0bccc' }
    expect(planCanvasColors(theme).overview).toMatch(/^#[0-9a-f]{6}$/i)
  })
})
