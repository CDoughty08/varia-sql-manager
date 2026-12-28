import type { EditorGroupService } from '../services/editor-groups'
import type { SsisPaneService } from '../services/panes'
import type { Disposable } from './types'
import { nextFrame } from './frame'
import { focusHeld } from './modal'
import { mainDocument, windows } from './windows'

/** How many frames the start waits for its document's page and editor: some seconds, for a slow machine's first draw. */
const startFrames = 240

/** The shown workspace's documents, and whether its editor panel shows them. */
export interface StartPlace { readonly groups: Pick<EditorGroupService, 'focusMain'>; readonly panes: { getSnapshot(): Pick<ReturnType<SsisPaneService['getSnapshot']>, 'editor'> } }

/**
 * The first place of the keyboard in `view`, which nothing has had since it opened: `enter` puts it there, asked again on
 * the next frames until its content is drawn. Only while focus is nowhere in that window and the user has pressed nothing in
 * it since this was made (a press in another window says nothing about this one), and only once it is the one in use: another
 * application, or another of Varia's windows, never loses the front to it. `begin` starts now, `wait` when the window next comes forward.
 */
export function firstFocus(view: Window | undefined, enter: () => void): Disposable & { begin(): void; wait(): void } {
  let cancel: (() => void) | undefined, waiting: Disposable | undefined, left = startFrames, done = false
  const dispose = () => { done = true; cancel?.(); waiting?.dispose(); pressed.dispose() }
  const pressed = windows.onDidInput(target => { if (target === view) dispose() })
  // Also on a page that holds it only until its content is drawn: such a page may still move, which drops the focus.
  const nowhere = (page: Document) => !page.activeElement || page.activeElement === page.body || page.activeElement.matches('[data-focus-stand-in]')
  const attempt = () => {
    cancel = undefined
    if (done || !view) return
    const page = view === windows.main ? mainDocument() : view.closed ? undefined : view.document
    if (!page || focusHeld() || !nowhere(page)) { dispose(); return }
    if (windows.active() !== view || !page.hasFocus()) { waitForWindow(view); return }
    enter()
    if (nowhere(page) && left-- > 0) cancel = nextFrame(attempt)
    else dispose()
  }
  const waitForWindow = (target: Window) => {
    const back = () => { waiting?.dispose(); waiting = undefined; cancel = nextFrame(attempt) }
    target.addEventListener('focus', back)
    waiting = { dispose: () => target.removeEventListener('focus', back) }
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
  return firstFocus(windows.main, () => {
    const { groups, panes } = shown()
    if (panes.getSnapshot().editor) groups.focusMain()
  })
}
