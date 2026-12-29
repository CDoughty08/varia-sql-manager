/** Shorter names are never cut in the middle: every place that shortens them has room for this much. */
const wholeName = 12
/** The end that stays, where the names of similar jobs differ (" - FULL", "-REPL01-12"). */
const keptEnd = 8

/** Where a job's name gives way when it does not fit: by length alone, as commas and backslashes in it mean nothing (`nameEnds` is for servers). */
export function jobNameEnds(name: string): { readonly start: string; readonly end: string } {
  const letters = [...name]
  return letters.length <= wholeName ? { start: name, end: '' } : { start: letters.slice(0, -keptEnd).join(''), end: letters.slice(-keptEnd).join('') }
}
