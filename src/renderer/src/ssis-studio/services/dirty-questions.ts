import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../../services/files'
import { unwrap, type SsisServiceHost } from './types'

/** The packages a question is about, or any package. A link in another one is not waited for. */
export type LinkedIn = string | ((packageId: string) => boolean) | undefined

export interface DirtyConfirmationOptions {
  readonly commitDiscard?: boolean
  /** A tab close may still be canceled after the editor questions, before any discard takes effect. */
  readonly confirmClose?: () => Promise<boolean> | undefined
}

/** Asks about each unsaved document that `selectDocs` gives, again after a link that was still running in the packages asked about. False once one is canceled. */
export async function confirmDirtyBySelector(
  host: SsisServiceHost,
  guard: SsisDirtyCloseGuard,
  discard: (id: string) => void,
  selectDocs: () => readonly SsisDirtyDocument[],
  linkedIn: LinkedIn,
  options?: DirtyConfirmationOptions
): Promise<boolean> {
  const commitDiscard = options?.commitDiscard ?? true, discardedRevisions = new Map<string, number>()
  let canceledId: string | undefined, settled = false
  try {
    for (;;) {
      if (!await askDirtyBySelector(host, guard, selectDocs, discardedRevisions, id => { canceledId = id })) return false
      if (options?.confirmClose) {
        // Finish the editor questions before asking to stop the run. Cancel must still restore pending discards.
        if (await host.packageLinks.whenNoneLeft(linkedIn)) continue
        const confirmation = options.confirmClose()
        if (confirmation && (!await confirmation || await host.packageLinks.whenNoneLeft(linkedIn))) return false
        if (host.isDisposed()) return false
        const changed = selectDocs().find(doc => discardedRevisions.get(doc.id) !== doc.revision)
        if (changed) throw new Error(`${changed.name} changed while confirming close. Review the latest changes before closing.`)
      }
      if (commitDiscard) for (const id of [...discardedRevisions.keys()]) {
        discard(id)
        discardedRevisions.delete(id)
      }
      // The editor that linked applies the rest of its changes after the link, which may be new ones to ask about.
      if (options?.confirmClose || !await host.packageLinks.whenNoneLeft(linkedIn)) break
    }
    settled = true
  } finally {
    if (!settled && !host.isDisposed()) guard.cancelClose?.(canceledId, [...discardedRevisions.keys()])
  }
  return settled
}

async function askDirtyBySelector(
  host: SsisServiceHost,
  guard: SsisDirtyCloseGuard,
  selectDocs: () => readonly SsisDirtyDocument[],
  discardedRevisions: Map<string, number>,
  canceled: (id: string) => void
): Promise<boolean> {
  const skippedIds = new Set<string>()
  for (;;) {
    const nextDoc = selectDocs().find(doc => !discardedRevisions.has(doc.id) && !skippedIds.has(doc.id))
    if (!nextDoc) break
    guard.prepareClose?.(nextDoc.id)
    const liveEntry = host.dirtyMap.get(nextDoc.id)
    const doc = liveEntry?.doc ?? nextDoc
    const decision = unwrap(await host.api.confirmClose(doc.name))
    if (host.isDisposed()) return false
    if (decision === 'cancel') {
      canceled(doc.id)
      return false
    }
    if (decision === 'save') {
      const saved = await guard.saveDocument(doc.id)
      if (!saved || host.isDisposed()) return false
      if (host.dirtyMap.get(doc.id)?.doc.revision !== undefined) {
        throw new Error(`${doc.name} changed while saving. Review the latest changes before closing.`)
      }
      if (!liveEntry) skippedIds.add(doc.id)
    } else {
      await guard.leaveDocument?.(doc.id)
      if (host.isDisposed()) return false
      const current = host.dirtyMap.get(doc.id)
      if (current && current.doc.revision !== doc.revision) {
        throw new Error(`${doc.name} changed while confirming close. Review the latest changes before closing.`)
      }
      if (current) discardedRevisions.set(doc.id, doc.revision)
      else skippedIds.add(doc.id)
    }
  }
  for (const [id, approvedRev] of discardedRevisions) {
    const current = host.dirtyMap.get(id)
    if (current && current.doc.revision !== approvedRev) {
      throw new Error(`${current.doc.name} changed while confirming close. Review the latest changes before closing.`)
    }
  }
  return true
}
