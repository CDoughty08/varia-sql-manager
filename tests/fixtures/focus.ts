/** What Chromium does to the focused control a render has just turned off, and happy-dom does not: the focus drops to the page, without a blur
 *  event. False when the focus is on nothing that was turned off. */
export function dropDisabledFocus(document: Document = globalThis.document): boolean {
  const element = document.activeElement as HTMLInputElement | null
  if (!element?.matches(':disabled')) return false
  const quiet = (event: Event) => event.stopImmediatePropagation(), view = document.defaultView!, types = ['blur', 'focusout']
  for (const type of types) view.addEventListener(type, quiet, true)
  // happy-dom blurs no disabled element.
  element.disabled = false
  element.blur()
  element.disabled = true
  for (const type of types) view.removeEventListener(type, quiet, true)
  return document.activeElement === document.body
}
