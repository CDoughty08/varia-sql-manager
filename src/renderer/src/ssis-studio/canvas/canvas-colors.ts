// The colors of the SSIS canvases and their minimap, shared by the designer and the comparison.
import { useMemo } from 'react'
import type { ResolvedTheme } from '../../../../shared/theme/types'
import { useSystemColors, type SystemPalette } from '../../live/LiveChart'
import type { SsisCanvasColors } from './SsisCanvasEngine'

export function ssisThemeColors({ type, colors }: Pick<ResolvedTheme, 'type' | 'colors'>): SsisCanvasColors {
  return {
    isDark: type === 'dark',
    canvas: colors['editor.background'],
    dots: colors['charts.canvasDots'],
    card: colors['editorWidget.background'],
    cardHeader: colors['sideBar.background'],
    containerBg: colors['sideBar.background'],
    overlay: colors['menu.background'],
    text: colors.foreground,
    textStrong: colors['settings.headerForeground'],
    muted: colors.descriptionForeground,
    border: colors['panel.border'],
    borderStrong: colors['editorWidget.border'],
    accent: colors.focusBorder,
    accentSurface: colors['list.inactiveSelectionBackground'],
    textAccent: colors['list.highlightForeground'],
    selection: colors['list.activeSelectionBackground'],
    success: colors.successForeground,
    error: colors.errorForeground,
    warning: colors.warningForeground,
    blue: colors['charts.blue'],
    purple: colors['charts.purple'],
    teal: colors['charts.green']
  }
}

/** How light a computed `rgb()` color is, enough to tell which of two is the lighter. */
function lightness(color: string): number {
  const [red = 0, green = 0, blue = 0] = (color.match(/[\d.]+/g) ?? []).map(Number)
  return red * 0.2126 + green * 0.7152 + blue * 0.0722
}

/** The canvas in the system colors: cards and lines in the text's color, the selection's color as a ring, since the text on
 *  a card stays in its own color. What the theme tells by hue alone needs words or a dash (constraint outcomes, statuses). */
export function ssisSystemColors({ text, canvas, gray, highlight }: SystemPalette): SsisCanvasColors {
  const drawn = (ink: string): SsisCanvasColors => ({
    isDark: lightness(canvas) < lightness(text),
    canvas,
    dots: gray,
    card: canvas,
    cardHeader: canvas,
    containerBg: canvas,
    overlay: canvas,
    text: ink,
    textStrong: ink,
    muted: ink,
    border: ink,
    borderStrong: ink,
    accent: highlight,
    accentSurface: canvas,
    textAccent: ink,
    selection: canvas,
    success: ink,
    error: ink,
    warning: ink,
    blue: ink,
    purple: ink,
    teal: ink
  })
  return { ...drawn(text), faded: drawn(gray) }
}

/** The theme's colors for an SSIS canvas, or the system's while forced colors are on. */
export function useSsisPalette({ type, colors }: Pick<ResolvedTheme, 'type' | 'colors'>): SsisCanvasColors {
  const system = useSystemColors()
  return useMemo(() => system ? ssisSystemColors(system) : ssisThemeColors({ type, colors }), [system, type, colors])
}
