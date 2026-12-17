import { queryHintIds } from '../query-hints/catalog'
import { hintAppearanceKey, hintStyles, isHintColor, sharedHintText, type HintAppearanceId, type HintStyle } from '../settings/query-hint-appearance'
import type { HintOverrides } from '../settings/query-hints'
import { builtinPalettes, isPaletteSlot } from './palette'
import { cssVariable, defaultFor } from './registry'

interface ColorPair { readonly dark: string, readonly light: string }

function builtin(id: HintAppearanceId, type: keyof ColorPair) {
  const slot = defaultFor(`editorHint.${id}`, type).slice(1)
  if (!isPaletteSlot(slot)) throw new Error('Expected a query hint palette slot')
  return builtinPalettes[type][slot]
}

export const queryHintColors = Object.fromEntries(queryHintIds.filter(id => id !== 'trace').map(id =>
  [id, { dark: builtin(id, 'dark'), light: builtin(id, 'light') }]
)) as Readonly<Record<HintAppearanceId, ColorPair>>

export function formatHint(text: string, style: HintStyle) {
  switch (style) {
    case 'middleDot': return '· ' + text
    case 'angleMarks': return `⟨${text}⟩`
    case 'brackets': return `[${text}]`
    default: return text
  }
}

function numberInRange(local: string | undefined, global: number | undefined, setting: typeof sharedHintText.fontSize | typeof sharedHintText.opacity) {
  const candidate = local === undefined || local === 'inherit' ? global : Number(local)
  return candidate !== undefined && Number.isInteger(candidate) && candidate >= setting.min && candidate <= setting.max
    ? candidate : setting.default
}

/** Preview both built-in schemes in Options. In the editor the theme's live CSS variable
 * supplies each unmodified colour, including in custom themes and popout windows. */
export function resolveHintAppearance(id: HintAppearanceId, values: HintOverrides, colors = queryHintColors[id]) {
  const local = values[hintAppearanceKey(id, 'style')]
  const style = local && local !== 'inherit' ? local : values['textEditor.queryHints.appearance.style']
  const dark = values[hintAppearanceKey(id, 'darkColor')]
  const light = values[hintAppearanceKey(id, 'lightColor')]
  return {
    style: style && Object.hasOwn(hintStyles, style) ? style : sharedHintText.style.default,
    fontSize: numberInRange(values[hintAppearanceKey(id, 'fontSize')], values['textEditor.queryHints.appearance.fontSize'], sharedHintText.fontSize),
    opacity: numberInRange(values[hintAppearanceKey(id, 'opacity')], values['textEditor.queryHints.appearance.opacity'], sharedHintText.opacity),
    darkColor: isHintColor(dark) ? dark : colors.dark,
    lightColor: isHintColor(light) ? light : colors.light
  }
}

export function editorHintAppearance(id: HintAppearanceId, values: HintOverrides) {
  const variable = cssVariable(`editorHint.${id}`)
  const { dark, light } = queryHintColors[id]
  const { style, fontSize, opacity, darkColor, lightColor } = resolveHintAppearance(id, values, {
    dark: `var(${variable}, ${dark})`, light: `var(${variable}, ${light})`
  })
  const ink = `light-dark(${lightColor}, ${darkColor})`
  return {
    style, fontSize,
    color: `color-mix(in srgb, ${ink} ${opacity}%, transparent)`,
    // A selection can pass underneath injected text. Keep the tint on the editor
    // surface so its contrast is stable without obscuring any selectable SQL.
    background: style === 'softFill' ? `color-mix(in srgb, ${ink} 9%, var(${cssVariable('editor.background')}))` : 'transparent'
  }
}
