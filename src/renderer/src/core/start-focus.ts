import type { EditorGroupService } from '../services/editor-groups'
import type { SsisPaneService } from '../services/panes'
import type { Disposable } from './types'
import { nextFrame } from './frame'
import { modalOpen } from './modal'
import { mainDocument, observeModalMutations, windows } from './windows'

/** How many frames the start waits for its document's page and editor: some seconds, for a slow machine's first draw. */
const startFrames = 240

/** The shown workspace's documents, and whether its editor panel shows them. */
export interface StartPlace { readonly groups: Pick<EditorGroupService, 'focusMain'>; readonly panes: { getSnapshot(): Pick<ReturnType<SsisPaneService['getSnapshot']>, 'editor'> } }

/**
 * The first place of the keyboard in `view`, which nothing has had since it opened: `enter` puts it there, asked again on
 * the next frames until its content is drawn. Only while focus is nowhere in that window and the user has pressed nothing in
 * it since this was made (a press in another window says nothing about this one), and only once it is the one in use: another
 * application, or another of Varia's windows, never loses the front to it. A dialog, which holds every window, only puts it
 * off, and a press while one is open is for that dialog. `begin` starts now, `wait` when the window next comes forward.
 */
export function firstFocus(view: Window | undefined, enter: () => void): Disposable & { begin(): void; wait(): void } {
  let cancel: (() => void) | undefined, waiting: Disposable | undefined, left = startFrames, done = false
  const dispose = () => { done = true; cancel?.(); waiting?.dispose(); pressed.dispose() }
  const pressed = windows.onDidInput(target => { if (target === view && !modalOpen()) dispose() })
  // Also on a page that holds it only until its content is drawn: such a page may still move, which drops the focus.
  const nowhere = (page: Document) => !page.activeElement || page.activeElement === page.body || page.activeElement.matches('[data-focus-stand-in]')
  const attempt = () => {
    cancel = undefined
    if (done || !view) return
    const page = view === windows.main ? mainDocument() : view.closed ? undefined : view.document
    if (!page) { dispose(); return }
    if (windows.active() !== view || !page.hasFocus()) { waitForWindow(view); return }
    if (modalOpen()) { waitForDialog(view, page); return }
    if (!nowhere(page)) { dispose(); return }
    enter()
    if (nowhere(page) && left-- > 0) cancel = nextFrame(attempt)
    else dispose()
  }
  const goOn = () => { waiting?.dispose(); waiting = undefined; cancel = nextFrame(attempt) }
  const waitForWindow = (target: Window) => {
    target.addEventListener('focus', goOn)
    waiting = { dispose: () => target.removeEventListener('focus', goOn) }
  }
  // The dialog is over the main window or in this one. Closing it can leave another window in use, which `attempt` waits for.
  const waitForDialog = (target: Window, page: Document) => {
    const closed = () => { if (!modalOpen()) goOn() }
    const watched = [...new Set([mainDocument() ?? page, page])].map(doc => observeModalMutations(doc, closed))
    target.addEventListener('focus', closed)
    waiting = { dispose: () => { target.removeEventListener('focus', closed); for (const one of watched) one.dispose() } }
  }
  return {
    begin: () => { if (!done && !cancel && !waiting) cancel = nextFrame(attempt) },
    wait: () => { if (!done && !cancel && !waiting && view) waitForWindow(view) },
    dispose
  }
}

/**
 * The keyboard's place once the start or the restore of the last session is done: the document the main window shows, as
 * after New Query. A closed editor panel stays closed: focusing its document would open it again.
 */
export function startFocus(shown: () => StartPlace): Disposable & { begin(): void } {
  const view = windows.main
  const enter = () => {
    const { groups, panes } = shown()
    if (panes.getSnapshot().editor) groups.focusMain()
  }
  let first = firstFocus(view, enter), disposed = false
  // Moving a query out of main or restoring its separate window can take the focused
  // element away after startup. Retry on return only when main has no control of its own.
  const returned = () => {
    const page = mainDocument()
    if (!view || windows.active() !== view || !page?.hasFocus() || modalOpen()
      || (page.activeElement && page.activeElement !== page.body)) return
    first.dispose()
    first = firstFocus(view, enter)
    first.begin()
  }
  return {
    begin() {
      if (disposed) return
      view?.addEventListener('focus', returned)
      first.begin()
    },
    dispose() {
      disposed = true
      view?.removeEventListener('focus', returned)
      first.dispose()
    }
  }
}
