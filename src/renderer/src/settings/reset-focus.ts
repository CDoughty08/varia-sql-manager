// Where the keyboard goes when a row's Reset button takes itself away.

/** What a row offers the focus, controls first; of a segmented control, its one tab stop. */
const controls = 'input:not(:disabled), select:not(:disabled), [role="radio"][tabindex="0"]:not(:disabled), button[aria-pressed]:not(:disabled)'

/**
 * Called before the reset, while the button still has the focus: moves it to the row's own control. When that one is
 * greyed, or the row `leaves` the list with its button, the next row's control has it, else the one before, else `otherwise`.
 */
export function focusBesideReset(button: HTMLElement, rowSelector: string, listSelector: string, { leaves = false, otherwise }: { readonly leaves?: boolean; readonly otherwise?: HTMLElement | null } = {}): void {
  const row = button.closest(rowSelector), own = leaves ? null : row?.querySelector<HTMLElement>(controls)
  if (own) { own.focus(); return }
  const others = [...button.closest(listSelector)?.querySelectorAll<HTMLElement>(controls) ?? []].filter(control => !row?.contains(control))
  const next = others.findIndex(control => button.compareDocumentPosition(control) & button.DOCUMENT_POSITION_FOLLOWING)
  ;(others[next] ?? others.at(-1) ?? otherwise)?.focus()
}
