// Pure rules for TimeField: a time of day as seconds since midnight, drawn as parts (hours, minutes, seconds, AM/PM) that are
// typed one digit at a time (3 then 0 is 30), stepped, cleared and pasted, and the picker's columns. TimeField.tsx draws them.

/** The clock the fields show. 12-hour, as the owner chose; msdb's own times and Varia's sentences stay 24-hour. */
export type TimeClock = '12' | '24'
export const timeFieldClock: TimeClock = '12'
export type TimePart = 'hours' | 'minutes' | 'seconds' | 'meridiem'
export interface TimeShape { readonly clock: TimeClock; readonly seconds: boolean }

export const dayEnd = 86_399
const clampDay = (value: number) => Math.min(dayEnd, Math.max(0, Math.floor(Number.isFinite(value) ? value : 0)))
const split = (value: number) => { const at = clampDay(value); return { h: Math.floor(at / 3600), m: Math.floor(at / 60) % 60, s: at % 60 } }
const join = (h: number, m: number, s: number) => h * 3600 + m * 60 + s
const pad = (value: number) => String(value).padStart(2, '0')

/** The parts a field of this shape draws, in order. */
export const timeParts = (shape: TimeShape): readonly TimePart[] =>
  [...['hours', 'minutes'] as const, ...shape.seconds ? ['seconds' as const] : [], ...shape.clock === '12' ? ['meridiem' as const] : []]

export const partNames: Readonly<Record<TimePart, string>> = { hours: 'Hours', minutes: 'Minutes', seconds: 'Seconds', meridiem: 'AM or PM' }

/** A part's lowest and highest number: AM is 0 and PM 1. */
export function partRange(part: TimePart, clock: TimeClock): readonly [number, number] {
  if (part === 'hours') return clock === '12' ? [1, 12] : [0, 23]
  if (part === 'meridiem') return [0, 1]
  return [0, 59]
}

/** A part's number as the field shows it (a 12-hour hour is 1 to 12). */
export function partNumber(value: number, part: TimePart, clock: TimeClock): number {
  const { h, m, s } = split(value)
  if (part === 'hours') return clock === '12' ? h % 12 || 12 : h
  if (part === 'minutes') return m
  if (part === 'seconds') return s
  return h < 12 ? 0 : 1
}

/** A part's text: two digits, or AM and PM. */
export const partText = (value: number, part: TimePart, clock: TimeClock): string =>
  part === 'meridiem' ? (partNumber(value, part, clock) ? 'PM' : 'AM') : pad(partNumber(value, part, clock))

/** The value with one part set to a number in its range; a 12-hour hour keeps its AM or PM. */
export function withPart(value: number, part: TimePart, number: number, clock: TimeClock): number {
  const { h, m, s } = split(value), [low, high] = partRange(part, clock), n = Math.min(high, Math.max(low, Math.trunc(number)))
  if (part === 'hours') return join(clock === '12' ? n % 12 + (h >= 12 ? 12 : 0) : n, m, s)
  if (part === 'minutes') return join(h, n, s)
  if (part === 'seconds') return join(h, m, n)
  return join(h % 12 + (n ? 12 : 0), m, s)
}

/**
 * Up or Down on a part. Minutes and seconds wrap within the hour and minute (59 to 00) without carrying. Hours step through the
 * day, so 11 AM steps up to 12 PM rather than back to midnight; AM/PM swaps.
 */
export function stepPart(value: number, part: TimePart, delta: number, clock: TimeClock): number {
  const { h, m, s } = split(value)
  if (part === 'hours') return join(((h + delta) % 24 + 24) % 24, m, s)
  if (part === 'minutes') return join(h, ((m + delta) % 60 + 60) % 60, s)
  if (part === 'seconds') return join(h, m, ((s + delta) % 60 + 60) % 60)
  return withPart(value, 'meridiem', h < 12 ? 1 : 0, clock)
}

/** Home and End: the part's lowest and highest number, as its spin button's range says (a 12-hour hour is 1 to 12). */
export const edgePart = (value: number, part: TimePart, end: boolean, clock: TimeClock): number => withPart(value, part, partRange(part, clock)[end ? 1 : 0], clock)

/** What one digit typed into a part does: the new value, the digits still building the part, and whether to move on. */
export interface TypedDigit { readonly value: number; readonly digits: string; readonly advance: boolean }

/**
 * A digit typed into a part, after the `digits` already typed there. Digits build up (3 then 0 is 30); a digit that would
 * pass the part's highest number starts it again. The part is complete, and the caret moves on, at two digits or once no
 * further digit could fit (a 7 in the minutes, a 2 in a 12-hour hour). A 12-hour hour of 0 waits for its second digit, and
 * 00 there is 12.
 */
export function typeDigit(value: number, part: TimePart, digits: string, digit: string, clock: TimeClock): TypedDigit {
  if (part === 'meridiem' || !/^\d$/.test(digit)) return { value, digits, advance: false }
  const [, high] = partRange(part, clock)
  let next = digits + digit, n = Number(next)
  if (next.length > 2 || n > high) { next = digit; n = Number(digit) }
  const complete = next.length === 2 || n * 10 > high
  if (part === 'hours' && clock === '12' && n === 0) {
    if (!complete) return { value, digits: next, advance: false }
    n = 12
  }
  return { value: withPart(value, part, n, clock), digits: complete ? '' : next, advance: complete }
}

/**
 * Backspace or Delete. With digits typed into the part, drops the last one, and the part goes back to the value it had before
 * them (`before`) once none is left; with none typed, clears the part to type again ('' draws as --) and keeps its value.
 */
export function eraseDigit(value: number, part: TimePart, digits: string | undefined, before: number, clock: TimeClock): { readonly value: number; readonly digits: string | undefined } {
  if (part === 'meridiem') return { value, digits }
  if (!digits) return { value, digits: '' }
  const next = digits.slice(0, -1), n = Number(next)
  if (next === '') return { value: before, digits: '' }
  if (part === 'hours' && clock === '12' && n === 0) return { value, digits: next }
  return { value: withPart(value, part, n, clock), digits: next }
}

/** A typed A or P: AM or PM. */
export const typeMeridiem = (value: number, key: string, clock: TimeClock): number | undefined =>
  clock === '12' && /^[ap]$/i.test(key) ? withPart(value, 'meridiem', /p/i.test(key) ? 1 : 0, clock) : undefined

/** A pasted time: 14:30, 2:30 PM, 2:30:05 pm, 02:30:05 or 2 PM; seconds left out are 0. Undefined when it is no time of day. */
export function parseTimeText(text: string): number | undefined {
  const match = /^\s*(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(?:([ap])\.?\s*m?\.?)?\s*$/i.exec(text)
  if (!match) return undefined
  const h = Number(match[1]), m = Number(match[2] ?? 0), s = Number(match[3] ?? 0), meridiem = match[4]?.toLowerCase()
  if (m > 59 || s > 59) return undefined
  if (meridiem) return h >= 1 && h <= 12 ? join(h % 12 + (meridiem === 'p' ? 12 : 0), m, s) : undefined
  if (match[2] === undefined) return undefined
  return h <= 23 ? join(h, m, s) : undefined
}

/** The whole time in words, as the field shows it: "2:30:00 PM", or "14:30:00" on a 24-hour clock. */
export function timeWords(value: number, shape: TimeShape): string {
  const { m, s } = split(value), hours = partNumber(value, 'hours', shape.clock)
  const clock = `${shape.clock === '12' ? hours : pad(hours)}:${pad(m)}${shape.seconds ? `:${pad(s)}` : ''}`
  return shape.clock === '12' ? `${clock} ${partText(value, 'meridiem', shape.clock)}` : clock
}

/** One column of the picker: its part, heading and options, each the value it sets and its text. */
export interface PickerColumn { readonly part: TimePart; readonly heading: string; readonly options: readonly { readonly value: number; readonly text: string; readonly selected: boolean }[] }

export function pickerColumns(value: number, shape: TimeShape): readonly PickerColumn[] {
  const numbers = (part: TimePart, list: readonly number[]) => list.map(n => ({ value: withPart(value, part, n, shape.clock), text: part === 'meridiem' ? (n ? 'PM' : 'AM') : pad(n), selected: partNumber(value, part, shape.clock) === n }))
  const count = (length: number, from = 0) => Array.from({ length }, (_, index) => index + from)
  const headings: Readonly<Record<TimePart, string>> = { hours: 'Hour', minutes: 'Min', seconds: 'Sec', meridiem: '' }
  return timeParts(shape).map(part => ({
    part, heading: headings[part],
    options: numbers(part, part === 'hours' ? shape.clock === '12' ? [12, ...count(11, 1)] : count(24) : part === 'meridiem' ? [0, 1] : count(60))
  }))
}

/**
 * Up, Down, Home or End in a picker column: the option to select. Up and Down wrap within the column (12 follows 11 on the same
 * AM or PM); Home and End go to its lowest and highest number, as in the field (1 and 12 for a 12-hour hour).
 */
export function pickerStep(column: PickerColumn, key: 'up' | 'down' | 'home' | 'end'): number | undefined {
  const at = column.options.findIndex(option => option.selected), last = column.options.length - 1
  const numbers = column.options.map(option => Number(option.text)), numeric = numbers.every(Number.isFinite)
  const edge = (end: boolean) => numeric ? numbers.indexOf(end ? Math.max(...numbers) : Math.min(...numbers)) : end ? last : 0
  const index = key === 'home' ? edge(false) : key === 'end' ? edge(true) : key === 'up' ? (at <= 0 ? last : at - 1) : (at < 0 || at >= last ? 0 : at + 1)
  return column.options[index]?.value
}

/** Where the picker goes: under the field, over it when there is more room there, and always inside the window. */
export function pickerPlace(field: { readonly top: number; readonly bottom: number; readonly left: number }, card: { readonly width: number; readonly height: number }, view: { readonly width: number; readonly height: number }): { readonly top: number; readonly left: number } {
  const inset = 8, gap = 4
  const below = view.height - field.bottom - gap - inset, above = field.top - gap - inset
  const wanted = card.height > below && above > below ? field.top - gap - card.height : field.bottom + gap
  return { top: Math.max(inset, Math.min(wanted, view.height - card.height - inset)), left: Math.max(inset, Math.min(field.left, view.width - card.width - inset)) }
}
