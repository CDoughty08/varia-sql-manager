import type { Disposable } from './types'
import { isElement } from './focus'
import { transientSurfaces } from './modal'
import { windows } from './windows'
import type { DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'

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
const bars = '.status-bar, .query-status-bar, .query-bar'
const chrome = `${bars}, .title-bar, [data-document-tab]`

/** Whether the keyboard is in no pane of the window: nothing has the focus, or only a bar around the query or its editor group itself (a press on the tab strip's blank part) does. */
export const focusOnChrome = (element: Element | null | undefined): boolean =>
  !element || element === element.ownerDocument.body || element.matches('.editor-groups .dv-groupview') || !!element.closest(chrome)

/**
 * What may close, commit or give up its list as the keyboard leaves it: the quick input, a menu, a popover, and any
 * text box or list of the app's own (a tab's new name, a designer cell, a filter). Monaco's typing surface and its
 * Find box stay as they are.
 */
export const leftBehind = (element: HTMLElement): boolean =>
  !!element.closest(`${transientSurfaces}, [role="menu"], .rename-box, .state-chip-popover, [role="dialog"]:not([aria-modal="true"])`)
  || element.matches('input, textarea, select, [role="combobox"], [contenteditable="true"]') && !element.closest('.monaco-editor')

/**
 * A press on a window's own dividers and the blank parts of the bars around a query keeps focus where it was (the query,
 * usually), so typing and F5 carry on. Chromium would otherwise give focus to the nearest focusable ancestor, or to nothing.
 * Their own handlers still run, and Tab still reaches the dividers that have keys. What acts on losing focus (`leftBehind`)
 * loses it, as from a press anywhere else, and has it back if it is still there. `closed` runs when the press closed what
 * had the focus, which is then nowhere.
 */
export function keepFocusOnChrome(target: Pick<Window, 'addEventListener' | 'removeEventListener'>, closed?: () => void): Disposable {
  let from: HTMLElement | undefined
  const nowhere = (owner: Document) => !owner.activeElement || owner.activeElement === owner.body
  const press = (event: PointerEvent) => {
    from = undefined
    if (event.button !== 0 || !isElement(event.target)) return
    const bar = event.target.closest(bars)
    if (!event.target.closest(dividers) && !(bar && pressesBlank(event, bar))) return
    event.preventDefault()
    const active = event.target.ownerDocument.activeElement
    if (!isElement(active) || nowhere(active.ownerDocument)) return
    from = active
    if (leftBehind(active)) active.blur()
  }
  // By now every other handler of the press has run: a popover it closed is gone, and another group's query has its focus.
  const pressed = () => {
    const element = from
    from = undefined
    if (element) queueMicrotask(() => {
      if (nowhere(element.ownerDocument) && element.isConnected) element.focus({ preventScroll: true })
      if (nowhere(element.ownerDocument)) closed?.()
    })
  }
  target.addEventListener('pointerdown', press, true)
  target.addEventListener('pointerdown', pressed)
  return { dispose: () => {
    target.removeEventListener('pointerdown', press, true)
    target.removeEventListener('pointerdown', pressed)
  } }
}

/** Focus for the active document after a press in `view` left it nowhere there, if that window draws it: never another window's, which would come forward. */
export function focusDrawnIn(view: Pick<Window, 'document'>, documents: Pick<DocumentService, 'getSnapshot' | 'focusActive'>, editorGroups: Pick<EditorGroupService, 'windowOf'>): void {
  const popout = view.document.querySelector<HTMLElement>('[data-query-popout-window]')?.dataset.queryPopoutWindow
  const { activeId } = documents.getSnapshot()
  if (activeId && windows.activeWorkspace() === 'sql' && editorGroups.windowOf(activeId) === popout) documents.focusActive()
}
