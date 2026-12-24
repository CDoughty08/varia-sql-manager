import { composite, contrast, hexColor, mix } from './color'
import type { ResolvedTheme } from './types'

export const activeTabEmphasisValues = ['abCombined', 'bottomBar', 'accentWash', 'floatingPill', 'leftBar', 'contrastSplit', 'baseline'] as const
export type ActiveTabEmphasis = typeof activeTabEmphasisValues[number]

export const indicatorColorModeValues = ['themeAccent', 'connectionColor', 'custom'] as const
export type IndicatorColorMode = typeof indicatorColorModeValues[number]

export const indicatorThicknessValues = ['1.5', '2', '2.5', '3', '3.5', '4'] as const
export type IndicatorThicknessPx = typeof indicatorThicknessValues[number]

export const unfocusedSplitEmphasisValues = ['muted', 'minimal', 'matchActive'] as const
export type UnfocusedSplitEmphasis = typeof unfocusedSplitEmphasisValues[number]

export const dialectIconColoringValues = ['dialectTinted', 'monochrome'] as const
export type DialectIconColoring = typeof dialectIconColoringValues[number]

export type TabEmphasisControl = 'color' | 'barH' | 'wash' | 'frame' | 'inactiveOp' | 'stripePct'

export interface TabStyleSpec {
  readonly id: ActiveTabEmphasis
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly isDefault?: boolean
  readonly span2?: boolean
  readonly barH: IndicatorThicknessPx
  readonly washPct: number
  readonly framePct: number
  readonly inactiveOp: number
  readonly stripePct: number
  readonly controls: readonly TabEmphasisControl[]
  readonly usesElevatedSurface: boolean
}

/** The least fading, in %, that keeps an inactive tab's name, session and environment tag at 4.5:1 in both built-in themes. */
export const defaultInactiveTabOpacity = 90

export const tabStyleSpecs: Readonly<Record<ActiveTabEmphasis, TabStyleSpec>> = {
  abCombined: {
    id: 'abCombined',
    label: 'A + B. Bottom Bar + Accent Wash',
    shortLabel: 'Bottom bar + wash (A + B)',
    description: 'Bottom indicator bar + soft accent wash + side hairlines + muted inactive top stripes.',
    isDefault: true,
    span2: true,
    barH: '2.5',
    washPct: 13,
    framePct: 36,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 32,
    controls: ['color', 'barH', 'wash', 'frame', 'inactiveOp', 'stripePct'],
    usesElevatedSurface: false
  },
  bottomBar: {
    id: 'bottomBar',
    label: 'A. Bottom Bar',
    shortLabel: 'Bottom bar (A)',
    description: 'Bottom focus bar paired with an elevated active tab surface.',
    barH: '2.5',
    washPct: 0,
    framePct: 0,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 36,
    controls: ['color', 'barH', 'wash', 'inactiveOp', 'stripePct'],
    usesElevatedSurface: true
  },
  accentWash: {
    id: 'accentWash',
    label: 'B. Accent Wash',
    shortLabel: 'Accent wash + frame (B)',
    description: 'Soft accent wash with crisp side hairlines.',
    barH: '2.5',
    washPct: 14,
    framePct: 42,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 28,
    controls: ['color', 'wash', 'frame', 'inactiveOp', 'stripePct'],
    usesElevatedSurface: false
  },
  floatingPill: {
    id: 'floatingPill',
    label: 'C. Floating Pill',
    shortLabel: 'Floating pill (C)',
    description: 'Elevated rounded pill with an outline ring and subtle shadow.',
    barH: '2.5',
    washPct: 6,
    framePct: 80,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 0,
    controls: ['color', 'frame', 'wash', 'inactiveOp'],
    usesElevatedSurface: true
  },
  leftBar: {
    id: 'leftBar',
    label: 'D. Left Bar',
    shortLabel: 'Left accent bar (D)',
    description: 'Full-height left focus bar on an elevated active tab surface.',
    barH: '3',
    washPct: 4,
    framePct: 0,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 28,
    controls: ['color', 'barH', 'wash', 'inactiveOp', 'stripePct'],
    usesElevatedSurface: true
  },
  contrastSplit: {
    id: 'contrastSplit',
    label: 'E. Top Focus',
    shortLabel: 'Top focus / bottom color (E)',
    description: 'Dedicated top focus bar with connection color along the bottom edge.',
    barH: '3',
    washPct: 0,
    framePct: 0,
    inactiveOp: defaultInactiveTabOpacity,
    stripePct: 52,
    controls: ['color', 'barH', 'wash', 'inactiveOp', 'stripePct'],
    usesElevatedSurface: true
  },
  baseline: {
    id: 'baseline',
    label: '0. Classic Bold',
    shortLabel: 'Classic bold only (0)',
    description: 'Classic top connection stripe with bold active tab title.',
    barH: '2.5',
    washPct: 0,
    framePct: 0,
    inactiveOp: 100,
    stripePct: 100,
    controls: ['inactiveOp', 'stripePct'],
    usesElevatedSurface: false
  }
}

export const defaultTabCustomColor = '#5da9e9'
export const worstCaseProdRedHex = '#e05252'

export const calmTabAccentSwatches: readonly { readonly name: string; readonly hex: string }[] = [
  { name: 'Varia Iris', hex: '#8f9cff' },
  { name: 'Steel Blue', hex: '#5da9e9' },
  { name: 'BigQuery Violet', hex: '#b388eb' },
  { name: 'Teal Mint', hex: '#4ecdc4' },
  { name: 'Amber Gold', hex: '#e9c46a' },
  { name: 'Coral Rose', hex: '#e76f7a' }
]

const hexColorPattern = /^#[0-9a-fA-F]{6}$/

export function sanitizeTabHexColor(value: unknown, fallback = defaultTabCustomColor): string {
  return typeof value === 'string' && hexColorPattern.test(value) ? value.toLowerCase() : fallback
}

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? Math.min(max, Math.max(min, Math.round(numeric))) : fallback
}

export interface TabEmphasisInput {
  readonly activeTabEmphasis?: unknown
  readonly indicatorColorMode?: unknown
  readonly indicatorCustomColor?: unknown
  readonly indicatorThicknessPx?: unknown
  readonly activeWashOpacity?: unknown
  readonly activeFrameOpacity?: unknown
  readonly inactiveTabOpacity?: unknown
  readonly inactiveConnectionStripeOpacity?: unknown
  readonly unfocusedSplitEmphasis?: unknown
  readonly showDialectIcons?: unknown
  readonly dialectIconColoring?: unknown
}

export function tabEmphasisInputFromSettings(values: Readonly<Record<string, unknown>>): TabEmphasisInput {
  return {
    activeTabEmphasis: values['textEditor.editorTab.activeTabEmphasis'],
    indicatorColorMode: values['textEditor.editorTab.indicatorColorMode'],
    indicatorCustomColor: values['textEditor.editorTab.indicatorCustomColor'],
    indicatorThicknessPx: values['textEditor.editorTab.indicatorThicknessPx'],
    activeWashOpacity: values['textEditor.editorTab.activeWashOpacity'],
    activeFrameOpacity: values['textEditor.editorTab.activeFrameOpacity'],
    inactiveTabOpacity: values['textEditor.editorTab.inactiveTabOpacity'],
    inactiveConnectionStripeOpacity: values['textEditor.editorTab.inactiveConnectionStripeOpacity'],
    unfocusedSplitEmphasis: values['textEditor.editorTab.unfocusedSplitEmphasis'],
    showDialectIcons: values['textEditor.editorTab.showDialectIcons'],
    dialectIconColoring: values['textEditor.editorTab.dialectIconColoring']
  }
}

export type TabEmphasisPresentation = ReturnType<typeof tabEmphasisPresentation>

export function tabEmphasisPresentation(input: TabEmphasisInput): {
  readonly styleId: ActiveTabEmphasis
  readonly colorMode: IndicatorColorMode
  readonly customColor: string
  readonly thicknessPx: IndicatorThicknessPx
  readonly washPct: number
  readonly framePct: number
  readonly inactiveOp: number
  readonly stripePct: number
  readonly unfocusedMode: UnfocusedSplitEmphasis
  readonly showDialectIcons: boolean
  readonly iconTint: DialectIconColoring
  readonly attributes: Readonly<Record<string, string>>
  readonly cssVariables: Readonly<Record<string, string>>
} {
  const styleId: ActiveTabEmphasis = activeTabEmphasisValues.includes(input.activeTabEmphasis as ActiveTabEmphasis)
    ? input.activeTabEmphasis as ActiveTabEmphasis
    : 'abCombined'
  const colorMode: IndicatorColorMode = indicatorColorModeValues.includes(input.indicatorColorMode as IndicatorColorMode)
    ? input.indicatorColorMode as IndicatorColorMode
    : 'themeAccent'
  const customColor = sanitizeTabHexColor(input.indicatorCustomColor)
  const thicknessPx: IndicatorThicknessPx = indicatorThicknessValues.includes(input.indicatorThicknessPx as IndicatorThicknessPx)
    ? input.indicatorThicknessPx as IndicatorThicknessPx
    : '2.5'
  const washPct = clampInt(input.activeWashOpacity, 0, 30, 13)
  const framePct = clampInt(input.activeFrameOpacity, 0, 80, 36)
  const inactiveOp = clampInt(input.inactiveTabOpacity, 45, 100, defaultInactiveTabOpacity)
  const stripePct = clampInt(input.inactiveConnectionStripeOpacity, 0, 100, 32)
  const unfocusedMode: UnfocusedSplitEmphasis = unfocusedSplitEmphasisValues.includes(input.unfocusedSplitEmphasis as UnfocusedSplitEmphasis)
    ? input.unfocusedSplitEmphasis as UnfocusedSplitEmphasis
    : 'muted'
  const showDialectIcons = input.showDialectIcons !== false && input.showDialectIcons !== 'false'
  const iconTint: DialectIconColoring = dialectIconColoringValues.includes(input.dialectIconColoring as DialectIconColoring)
    ? input.dialectIconColoring as DialectIconColoring
    : 'dialectTinted'

  const attributes: Record<string, string> = {
    'data-tab-style': styleId,
    'data-focus-mode': colorMode,
    'data-unfocused-mode': unfocusedMode,
    'data-dialect-icons': showDialectIcons ? 'true' : 'false',
    'data-icon-tint': iconTint
  }

  const cssVariables: Record<string, string> = {
    '--tab-focus-color': colorMode === 'custom' ? customColor : 'var(--varia-tab-activeBorderTop)',
    '--tab-bar-h': `${thicknessPx}px`,
    '--tab-wash-opacity': (washPct / 100).toFixed(2),
    '--tab-frame-opacity': (framePct / 100).toFixed(2),
    '--tab-inactive-opacity': (inactiveOp / 100).toFixed(2),
    '--tab-stripe-opacity': (stripePct / 100).toFixed(2)
  }

  return {
    styleId,
    colorMode,
    customColor,
    thicknessPx,
    washPct,
    framePct,
    inactiveOp,
    stripePct,
    unfocusedMode,
    showDialectIcons,
    iconTint,
    attributes,
    cssVariables
  }
}

/**
 * Computes WCAG 2.x contrast of `foregroundHex` over `backgroundHex` mixed with `tintHex` at `washPct` (0..30%).
 * Translucent backgrounds are composited over `editor.background` first, matching browser rendering.
 */
export function tabWashMixContrast(
  foregroundHex: string,
  backgroundHex: string,
  tintHex: string,
  washPct: number,
  backdropHex?: string
): number {
  const fg = hexColor(foregroundHex)
  const bgRaw = hexColor(backgroundHex)
  const bg = bgRaw.a < 255 && backdropHex ? composite(bgRaw, hexColor(backdropHex)) : { ...bgRaw, a: 255 }
  const tintRaw = hexColor(tintHex)
  const tint = tintRaw.a < 255 ? composite(tintRaw, bg) : { ...tintRaw, a: 255 }
  const amount = Math.min(1, Math.max(0, washPct / 100))
  const mixed = mix(bg, tint, amount)
  return contrast(fg, mixed)
}

/** Minimum active tab title contrast across the theme's active/elevated surfaces at the given wash opacity. */
export function activeTabTitleContrast(theme: ResolvedTheme, tintHex: string, washPct: number): number {
  const editorBg = theme.colors['editor.background']
  const titleFg = theme.colors['tab.activeForeground']
  const surfaces = [theme.colors['documentTabs.activeBackground'], theme.colors['documentTabs.elevatedBackground']]
  return Math.min(...surfaces.map(surface => tabWashMixContrast(titleFg, surface, tintHex, washPct, editorBg)))
}
