export type StatePopoverPlacement = 'above' | 'below'
export type StatePopoverEdge = 'start' | 'end'

export interface StatePopoverEntry {
  readonly id: string
  readonly pinned: boolean
  readonly placement: StatePopoverPlacement
  readonly edge: StatePopoverEdge
  readonly close: () => void
  readonly notify: () => void
}

interface ActiveEntry extends StatePopoverEntry {
  height: number
}

const GAP = 8

class DocumentPopoverCoordinator {
  private readonly entries = new Map<string, ActiveEntry>()

  register(entry: StatePopoverEntry): () => void {
    // Transient popovers are mutually exclusive within a single window/document.
    if (!entry.pinned) {
      for (const existing of [...this.entries.values()]) {
        if (!existing.pinned && existing.id !== entry.id) existing.close()
      }
    }
    const active: ActiveEntry = { ...entry, height: 0 }
    this.entries.set(entry.id, active)
    if (entry.pinned) this.notifyPeers(entry.placement, entry.edge, entry.id)
    return () => {
      const removed = this.entries.get(entry.id)
      if (!removed) return
      this.entries.delete(entry.id)
      if (removed.pinned) this.notifyPeers(removed.placement, removed.edge, entry.id)
    }
  }

  updateHeight(id: string, height: number): void {
    const entry = this.entries.get(id)
    if (!entry || Math.abs(entry.height - height) < 1) return
    entry.height = height
    if (entry.pinned) this.notifyPeers(entry.placement, entry.edge, id)
  }

  stackOffset(id: string): number {
    const target = this.entries.get(id)
    if (!target || !target.pinned) return 0
    let offset = 0
    for (const entry of this.entries.values()) {
      if (entry.id === id) break
      if (entry.pinned && entry.placement === target.placement && entry.edge === target.edge && entry.height > 0) {
        offset += entry.height + GAP
      }
    }
    return offset
  }

  private notifyPeers(placement: StatePopoverPlacement, edge: StatePopoverEdge, excludeId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.id !== excludeId && entry.pinned && entry.placement === placement && entry.edge === edge) {
        entry.notify()
      }
    }
  }
}

const coordinators = new WeakMap<Document, DocumentPopoverCoordinator>()

function coordinatorFor(doc: Document): DocumentPopoverCoordinator {
  let coordinator = coordinators.get(doc)
  if (!coordinator) {
    coordinator = new DocumentPopoverCoordinator()
    coordinators.set(doc, coordinator)
  }
  return coordinator
}

export function registerStatePopover(doc: Document, entry: StatePopoverEntry): () => void {
  return coordinatorFor(doc).register(entry)
}

export function updateStatePopoverHeight(doc: Document, id: string, height: number): void {
  coordinatorFor(doc).updateHeight(id, height)
}

export function getStatePopoverStackOffset(doc: Document, id: string): number {
  return coordinatorFor(doc).stackOffset(id)
}
