import type { Disposable } from './types'
import { isElement } from './focus'

/** What takes a press for itself. A disabled control is as blank as the bar around it. */
const controls = 'button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex], [contenteditable="true"], [draggable="true"]'

/** Whether a primary press landed on a blank part of `bar`: on none of its controls, nor in a popover React nests in it. */
export function pressesBlank(event: Pick<PointerEvent, 'button' | 'target'>, bar: Element): boolean {
  const target = event.target
  if (event.button !== 0 || !isElement(target) || !bar.contains(target)) return false
  const control = target.closest(controls)
  return !control || !bar.contains(control) || control === bar
}

const dividers = '.dv-sash, .output-sash'
const bars = '.status-bar, .query-status-bar'
const chrome = `${bars}, .query-bar, .title-bar, [data-document-tab]`

/** Whether the keyboard is in no pane of the window: nothing has the focus, or only a bar around the query or its editor group itself (a press on the tab strip's blank part) does. */
export const focusOnChrome = (element: Element | null | undefined): boolean =>
  !element || element === element.ownerDocument.body || element.matches('.editor-groups .dv-groupview') || !!element.closest(chrome)

/**
 * A press on a window's own dividers and blank status bar keeps focus where it was (the query, usually), so typing and F5
 * carry on. Chromium would otherwise give focus to the nearest focusable ancestor, or to nothing. Their own handlers still
 * run, and Tab still reaches the dividers that have keys.
 */
export function keepFocusOnChrome(target: Pick<Window, 'addEventListener' | 'removeEventListener'>): Disposable {
  const press = (event: PointerEvent) => {
    if (event.button !== 0 || !isElement(event.target)) return
    const bar = event.target.closest(bars)
    if (event.target.closest(dividers) || bar && pressesBlank(event, bar)) event.preventDefault()
  }
  target.addEventListener('pointerdown', press, true)
  return { dispose: () => target.removeEventListener('pointerdown', press, true) }
}
