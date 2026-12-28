import type { DocumentService } from '../services/documents'
import { nextFrame } from './frame'
import { focusHeld, focusWhenDrawn } from './modal'

/**
 * Puts the keyboard in the document a command just opened or activated, as SSMS does; it stays in the tree, on the tab last
 * clicked or on a toolbar otherwise. At once, so the next key is typed there; and again a frame later, when a palette or
 * menu has closed and given focus back, or the closed Query Editor panel shows the document. `elsewhere` is asked both
 * times: true leaves focus alone, for a file that took the user to SSIS Studio.
 */
export function focusOpened(documents: Pick<DocumentService, 'focusActive'>, elsewhere: () => boolean = () => false): void {
  if (elsewhere()) return
  if (!focusHeld()) documents.focusActive()
  focusWhenDrawn(nextFrame, () => { if (!elsewhere()) documents.focusActive() }, { preserveUserInput: true })
}
