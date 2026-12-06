import type { KeyboardEvent } from 'react'
import { isElement } from './core/focus'

const tabbableSelector = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
const documentPositionFollowing = 4

function isTabbable(item: HTMLElement): boolean {
  const tabindex = item.getAttribute('tabindex')
  if (tabindex !== null && Number.parseInt(tabindex, 10) < 0) return false
  if (item.closest('[inert]')) return false
  if (!item.getClientRects().length) return false
  const style = item.ownerDocument.defaultView?.getComputedStyle?.(item)
  if (style && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false
  return true
}

/**
 * Keeps Tab inside a modal dialog: Tab past its last control goes to the first, and Shift+Tab before the first (or from
 * the dialog itself, focused by a press on its text) to the last.
 */
export function trapFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return
  // Composite widgets (a tree, a grid, a read-only value) take focus through tabindex="0" and are tab stops too.
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(tabbableSelector)].filter(isTabbable)
  if (!items.length) { event.preventDefault(); return }
  // The dialog's own document: a popout window's is not the main window's.
  const first = items[0], last = items.at(-1)!, active = event.currentTarget.ownerDocument.activeElement
  const activeEl = isElement(active) ? active : undefined
  const beforeFirst = !!activeEl && activeEl !== event.currentTarget && !!(activeEl.compareDocumentPosition(first) & documentPositionFollowing)
  const afterLast = !!activeEl && activeEl !== event.currentTarget && !!(last.compareDocumentPosition(activeEl) & documentPositionFollowing)
  if (event.shiftKey && (active === first || active === event.currentTarget || beforeFirst)) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && (active === last || afterLast)) { event.preventDefault(); first.focus() }
}
