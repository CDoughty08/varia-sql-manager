import { isElement } from './focus'
import type { Disposable } from './types'

export type NumberWheelTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>

/**
 * Stops the mouse wheel from silently stepping a focused `<input type="number">` while scrolling a form (Options,
 * PropertyGrid, dialogs). Uses a passive capture-phase listener so scrolling stays smooth, and reads `ownerDocument`
 * and `tagName` rather than `instanceof HTMLElement` so child dialog and popout windows work too (docs/popout-windows.md).
 */
export function guardNumberWheel(target: NumberWheelTarget): Disposable {
  const onWheel = (event: Event) => {
    const node = event.target
    if (!isElement(node) || node.tagName.toUpperCase() !== 'INPUT') return
    if (String((node as Partial<HTMLInputElement>).type ?? '').toLowerCase() !== 'number') return
    const doc = node.ownerDocument
    if (doc?.activeElement !== node) return
    const modal = node.closest('[aria-modal="true"]')
    node.blur()
    // Inside a modal (including a DialogWindow OS window where guardModals is not mounted), keep focus on the modal
    // container rather than dropping to body so Escape, Tab, and macOS ⌘W keep working.
    if (isElement(modal) && (typeof modal.hasAttribute === 'function' ? modal.hasAttribute('tabindex') : modal.tabIndex === -1)) {
      const after = doc.activeElement
      if (!after || after === doc.body || (isElement(after) && !modal.contains(after))) {
        modal.focus({ preventScroll: true })
      }
    }
  }
  target.addEventListener('wheel', onWheel, { capture: true, passive: true })
  return { dispose: () => target.removeEventListener('wheel', onWheel, { capture: true }) }
}
