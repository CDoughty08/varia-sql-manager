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
    if (node.ownerDocument?.activeElement === node) node.blur()
  }
  target.addEventListener('wheel', onWheel, { capture: true, passive: true })
  return { dispose: () => target.removeEventListener('wheel', onWheel, { capture: true }) }
}
