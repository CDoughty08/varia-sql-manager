// The filter boxes of SSIS Studio (.ssis-search-box): what they match and how their clear button works.

/** Matches the text a row shows. Type names stay out: 'sql' is in the full name of every installed extension. */
export function matchesShownText(query: string, ...shown: readonly (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase()
  return !q || shown.some(text => text?.toLowerCase().includes(q))
}

/** Clears a filter and leaves the focus in its box, because the clear button goes away with the text. */
export function clearSearchBox(button: HTMLElement, clear: () => void): void {
  button.closest('.ssis-search-box')?.querySelector('input')?.focus()
  clear()
}
