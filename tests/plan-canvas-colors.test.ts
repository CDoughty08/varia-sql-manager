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
})
