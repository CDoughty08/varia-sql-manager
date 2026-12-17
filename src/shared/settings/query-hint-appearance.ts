import type { QueryHintId } from '../query-hints/catalog'
import { choice, hintPrefix, range } from './query-hint-controls'

/** Tracing highlights SQL ranges. Only hints that draw a label have text controls. */
export type HintAppearanceId = Exclude<QueryHintId, 'trace'>
export const hintStyles = {
  softFill: 'Soft fill', middleDot: 'Middle dot', angleMarks: 'Angle marks', plain: 'Plain text', brackets: 'Brackets'
} as const
export type HintStyle = keyof typeof hintStyles

const sizes = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32] as const
const opacities = [70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100] as const
export const sharedHintText = {
  style: choice('Hint style', hintStyles, 'softFill'),
  fontSize: range('Hint font size', sizes[0], sizes.at(-1)!, 12, 'px'),
  opacity: range('Text opacity', opacities[0], opacities.at(-1)!, 85, '%')
}

// Build an ordered list directly. Enumerating integer-like object keys would put Inherit last.
function inheritedRange<N extends number>(label: string, options: readonly N[], unit: string) {
  const values = [
    { value: 'inherit' as const, label: 'Inherit' },
    ...options.map(n => ({ value: `${n}` as const, label: n + unit }))
  ]
  return { label, type: 'enum', values, default: 'inherit' } as const
}

const hex = /#[a-fA-F0-9]{6}/
export function isHintColor(value: unknown): value is `#${string}` {
  return typeof value === 'string' && value.length === 7 && hex.test(value)
}
const color = (label: string) => ({
  label, type: 'text', default: '', maxLength: 7, pattern: `(?:${hex.source})?`, placeholder: 'Theme color',
  patternHint: 'must be empty or a six-digit hex color such as #336699'
} as const)

export const hintAppearanceControls = {
  style: choice('Style', { inherit: 'Inherit', ...hintStyles }, 'inherit'),
  fontSize: inheritedRange('Font size', sizes, ' px'),
  opacity: inheritedRange('Text opacity', opacities, '%'),
  darkColor: color('Dark theme color'),
  lightColor: color('Light theme color')
}
export type HintAppearanceOption = keyof typeof hintAppearanceControls
export const hintAppearanceOptions: readonly HintAppearanceOption[] = Object.keys(hintAppearanceControls) as HintAppearanceOption[]
export function hintAppearanceKey<I extends HintAppearanceId, O extends HintAppearanceOption>(id: I, option: O) {
  return `${hintPrefix}.${id}.appearance.${option}` as const
}
