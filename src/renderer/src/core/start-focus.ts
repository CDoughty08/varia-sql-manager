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
 * The keyboard's place once the start or the restore of the last session is done: the document the main window shows, as
 * after New Query. Only while focus is nowhere and the user has pressed nothing since this was made, and only once the
 * main window is the one in use: another application, or a restored query window, never loses the front to it.
 * A closed editor panel stays closed: focusing its document would open it again.
 */
export function startFocus(shown: () => StartPlace): Disposable & { begin(): void } {
  const input = windows.inputRevision
  let cancel: (() => void) | undefined, waiting: Disposable | undefined, left = startFrames, disposed = false
  // Also on a page that holds it only until its content is drawn: such a page may still move, which drops the focus.
  const nowhere = (page: Document) => !page.activeElement || page.activeElement === page.body || page.activeElement.matches('[data-focus-stand-in]')
  const attempt = () => {
    cancel = undefined
    const page = mainDocument()
    if (disposed || !page || !windows.main || input !== windows.inputRevision || focusHeld() || !nowhere(page)) return
    if (windows.active() !== windows.main || !page.hasFocus()) { waitForWindow(windows.main); return }
    const { groups, panes } = shown()
    if (panes.getSnapshot().editor && groups.focusMain() && !nowhere(page)) return
    if (left-- > 0) cancel = nextFrame(attempt)
  }
  const waitForWindow = (view: Window) => {
    const back = () => { waiting?.dispose(); waiting = undefined; cancel = nextFrame(attempt) }
    view.addEventListener('focus', back)
    waiting = { dispose: () => view.removeEventListener('focus', back) }
  }
  return {
    begin: () => { if (!disposed && !cancel && !waiting) cancel = nextFrame(attempt) },
    dispose: () => { disposed = true; cancel?.(); waiting?.dispose() }
  }
}
