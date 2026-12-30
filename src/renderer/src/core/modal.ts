import { windows } from './windows'

const isHiddenWorkspaceModal = (element: Element | null | undefined): boolean =>
  typeof element?.closest === 'function' && !!element.closest('[data-workspace-hidden="true"]')

const visibleModalsIn = (doc: Document): Element[] => {
  if (typeof doc.querySelectorAll === 'function') {
    return [...doc.querySelectorAll('[aria-modal="true"]')].filter(element => !isHiddenWorkspaceModal(element))
  }
  const single = typeof doc.querySelector === 'function' ? doc.querySelector('[aria-modal="true"]') : null
  return single && !isHiddenWorkspaceModal(single) ? [single] : []
}

/**
 * A modal dialog owns the keyboard and the workbench behind it: keys, menus, and the palette do not act while one is open.
 * A dialog over the main window holds every popout window too. A dialog window (Tools › Options, Help › About) holds only
 * itself: while the user is in it, it owns the keys; in the main window, the workbench works beside it.
 */
export const modalOpen = (): boolean => {
  if (typeof document === 'undefined') return false
  if (visibleModalsIn(document).length > 0) return true
  const active = windows.activeDocument()
  return !!active && active !== document && visibleModalsIn(active).length > 0
}

/** The modal dialog the user is in: a dialog window's while the user is in it (one may be open over the main window too), else the top one over the main window. */
export function openModal(): Element | undefined {
  if (typeof document === 'undefined') return undefined
  const active = windows.activeDocument()
  const inWindow = active && active !== document ? visibleModalsIn(active).at(-1) : undefined
  return inWindow ?? visibleModalsIn(document).at(-1)
}

/** Transient surfaces that take focus only while open (the quick input and the menus): closing them gives focus back. */
export const transientSurfaces = '.quick-input, .menu-layer, .title-bar-menus'

/** Focus stays where it is: a modal dialog is open, or the quick input or a menu has focus (moving it would close them). */
export const focusHeld = (): boolean => modalOpen() || (typeof document !== 'undefined' && !!windows.activeElement()?.closest(transientSurfaces))

let yielding = false
/** Whether the focus is being asked for only until something else takes it (`focusUnlessTaken`). */
export const focusYields = (): boolean => yielding
/** Whether nothing has the focus in the window the user is in. */
export const focusFree = (): boolean => { const active = windows.activeElement(); return !active || active === active.ownerDocument.body }
/**
 * Runs `request`, which gives a document the focus. One that takes it only on the next frame then leaves it with what has it
 * by then: a press that closes a menu gives it to the control it lands on, after the menu has asked.
 */
export function focusUnlessTaken(request: () => void): void {
  const outer = yielding
  yielding = true
  try { request() } finally { yielding = outer }
}

/**
 * Runs `focus` (a document putting focus in itself) once the document has drawn, on `frame`, unless focus is held then.
 * A throttled frame (a hidden or background window) can come long after the command that opened the document, after the
 * user opened the palette (F1 just after View › Activity Monitor), a menu or a dialog, which keeps focus.
 */
export function focusWhenDrawn(frame: (callback: () => void) => unknown, focus: () => void, options: { preserveUserInput?: boolean } = {}): void {
  const input = windows.inputRevision, yields = focusYields()
  frame(() => { if (!focusHeld() && (!yields || focusFree()) && (!options.preserveUserInput || input === windows.inputRevision)) focus() })
}
