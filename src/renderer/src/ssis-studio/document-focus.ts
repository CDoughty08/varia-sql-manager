import { focusFirst } from '../core/focus'
import { windowOf } from '../core/windows'

/** What takes the keyboard in an SSIS document, best first: the canvas that shows, the shown surface's tab where it has no canvas, else the document's first control. */
const places = ['.ssis-canvas-surface', '.ssis-sub-tab.is-active', 'button:not(:disabled), input:not(:disabled), [tabindex="0"]']

/** Gives the keyboard to what is drawn in `area`, an SSIS document or its designer; false when nothing there takes it. */
export const focusContent = (area: HTMLElement): boolean =>
  focusFirst(places.flatMap(place => [...area.querySelectorAll<HTMLElement>(place)]).filter(element => !element.closest('[hidden]')))

/**
 * For a document's bare panel that got the focus: it holds it only until something in it can, however long a package
 * takes to load. A panel that is drawn already keeps it, for a press on its blank part. Dispose it with the panel.
 */
export function handOnFocus(panel: HTMLElement): { dispose(): void } {
  const drawn = places.some(place => panel.querySelector(place))
  const Observer = windowOf(panel).MutationObserver ?? MutationObserver
  const observer = new Observer(() => { if (panel.ownerDocument.activeElement !== panel || focusContent(panel)) observer.disconnect() })
  if (!drawn) observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden'] })
  return { dispose: () => observer.disconnect() }
}
