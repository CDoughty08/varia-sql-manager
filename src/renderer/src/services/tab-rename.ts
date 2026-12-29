import { focusToReturn } from '../core/focus'
import { SnapshotStore } from '../core/store'
import type { DocumentService } from './documents'

/** The tab whose name is being edited in the strip ('' for none), and where focus returns when it finishes. */
export interface TabRenameSnapshot { readonly id: string; readonly returnTo?: HTMLElement | null }

function captureReturnTarget(): HTMLElement | null {
  const active = focusToReturn()
  if (!active || active === active.ownerDocument.body || active.closest('.tab-rename')) return null
  return active
}

/**
 * Rename Tab's inline edit: the command, F2 on a focused tab and a double-click start it, and the strip shows a text box
 * in that tab until it is committed (Enter, or focus leaving it) or cancelled (Escape). One tab at a time.
 */
export class TabRenameService extends SnapshotStore<TabRenameSnapshot> {
  constructor(private readonly documents: Pick<DocumentService, 'get' | 'rename'>) { super({ id: '' }) }
  start(id: string, returnTo?: HTMLElement | null): boolean {
    if (!this.documents.get(id)) return false
    const target = returnTo !== undefined ? returnTo : captureReturnTarget()
    const current = this.getSnapshot()
    if (current.id !== id || current.returnTo !== target) this.publish({ id, returnTo: target })
    return true
  }
  /** Gives the tab `value` as its name (see DocumentService.rename) and ends the edit. */
  commit(id: string, value: string): void {
    if (this.getSnapshot().id !== id) return
    this.publish({ id: '' })
    this.documents.rename(id, value)
  }
  cancel(): void { if (this.getSnapshot().id) this.publish({ id: '' }) }
}
