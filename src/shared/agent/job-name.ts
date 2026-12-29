/** Shorter names are never cut in the middle: every place that shortens them has room for this much. */
const wholeName = 12
/** The end that stays, where the names of similar jobs differ (" - FULL", "-REPL01-12"). */
const keptEnd = 8

/** What a reader takes for one letter: an accent stays on its letter, and a joined emoji or a flag in one piece. */
const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** Hebrew, Arabic and the other scripts written from right to left, with the marks that turn the direction. */
const rightToLeft = /[\u0590-\u08ff\u200f\u202b\u202e\u2067\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u

/**
 * Where a job's name gives way when it does not fit: by length alone, as commas and backslashes in it mean nothing (`nameEnds` is for servers).
 * The two parts are drawn from left to right, so a name with any right-to-left letter stays whole (`end` is empty) and is cut at its own end.
 */
export function jobNameEnds(name: string): { readonly start: string; readonly end: string } {
  if (rightToLeft.test(name)) return { start: name, end: '' }
  const parts = Array.from(letters.segment(name), part => part.segment)
  return parts.length <= wholeName ? { start: name, end: '' } : { start: parts.slice(0, -keptEnd).join(''), end: parts.slice(-keptEnd).join('') }
}
