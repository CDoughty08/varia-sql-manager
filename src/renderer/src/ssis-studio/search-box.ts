/** Matches the text a row shows, for the filter boxes of SSIS Studio. Type names stay out: 'sql' is in the full name of every installed extension. */
export function matchesShownText(query: string, ...shown: readonly (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase()
  return !q || shown.some(text => text?.toLowerCase().includes(q))
}
