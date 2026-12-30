import type { KeyboardEvent } from 'react'
import { isElement } from './core/focus'

const tabbableSelector = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
const documentPositionFollowing = 4

function isInDisabledFieldset(item: HTMLElement): boolean {
  let fieldset = item.parentElement?.closest('fieldset[disabled]')
  while (fieldset) {
    const firstLegend = [...fieldset.children].find(child => child.tagName === 'LEGEND')
    if (!firstLegend || !firstLegend.contains(item)) return true
    fieldset = fieldset.parentElement?.closest('fieldset[disabled]')
  }
  return false
}

function isInClosedDetails(item: HTMLElement): boolean {
  let details = item.parentElement?.closest('details:not([open])')
  while (details) {
    const firstSummary = [...details.children].find(child => child.tagName === 'SUMMARY')
    if (!firstSummary || (firstSummary !== item && !firstSummary.contains(item))) return true
    details = details.parentElement?.closest('details:not([open])')
  }
  return false
}

function isTabbable(item: HTMLElement): boolean {
  const tabindex = item.getAttribute('tabindex')
  if (tabindex !== null && Number.parseInt(tabindex, 10) < 0) return false
  if (item.closest('[inert]')) return false
  if (item.matches('button, input, select, textarea') && isInDisabledFieldset(item)) return false
  if (isInClosedDetails(item)) return false
  if (item.tagName === 'SUMMARY' && tabindex === null) {
    const parent = item.parentElement
    if (!parent || parent.tagName !== 'DETAILS') return false
    const firstSummary = [...parent.children].find(child => child.tagName === 'SUMMARY')
    if (firstSummary !== item) return false
  }
  if (!item.getClientRects().length) return false
  const style = item.ownerDocument.defaultView?.getComputedStyle?.(item)
  if (style && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false
  return true
}

function collapseRadioGroups(items: HTMLElement[], active: Element | null, shiftKey: boolean): HTMLElement[] {
  const groups = new Map<string, HTMLInputElement[]>()
  for (const item of items) {
    if (item.tagName !== 'INPUT' || (item as HTMLInputElement).type !== 'radio') continue
    const radio = item as HTMLInputElement
    if (!radio.name) continue
    const list = groups.get(radio.name)
    if (list) list.push(radio)
    else groups.set(radio.name, [radio])
  }
  if (groups.size === 0) return items
  const kept = new Set<HTMLInputElement>()
  for (const radios of groups.values()) {
    const focused = radios.find(radio => radio === active)
    const checked = radios.find(radio => radio.checked)
    const chosen = focused ?? checked ?? (shiftKey ? radios.at(-1)! : radios[0]!)
    kept.add(chosen)
  }
  return items.filter(item => {
    if (item.tagName !== 'INPUT' || (item as HTMLInputElement).type !== 'radio') return true
    const radio = item as HTMLInputElement
    return !radio.name || kept.has(radio)
  })
}

/**
 * Keeps Tab inside a modal dialog: Tab past its last control goes to the first, and Shift+Tab before the first (or from
 * the dialog itself, focused by a press on its text) to the last.
 */
export function trapFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return
  // The dialog's own document: a popout window's is not the main window's.
  const active = event.currentTarget.ownerDocument.activeElement
  // Composite widgets (a tree, a grid, a read-only value) take focus through tabindex="0" and are tab stops too.
  const items = collapseRadioGroups(
    [...event.currentTarget.querySelectorAll<HTMLElement>(tabbableSelector)].filter(isTabbable),
    active,
    event.shiftKey
  )
  if (!items.length) { event.preventDefault(); return }
  const first = items[0], last = items.at(-1)!
  const activeEl = isElement(active) ? active : undefined
  const beforeFirst = !!activeEl && activeEl !== event.currentTarget && !!(activeEl.compareDocumentPosition(first) & documentPositionFollowing)
  const afterLast = !!activeEl && activeEl !== event.currentTarget && !!(last.compareDocumentPosition(activeEl) & documentPositionFollowing)
  if (event.shiftKey && (active === first || active === event.currentTarget || beforeFirst)) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && (active === last || afterLast)) { event.preventDefault(); first.focus() }
}
