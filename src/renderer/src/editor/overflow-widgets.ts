/**
 * Each query editor draws its widgets (hover, suggest, find's overflow) in a node of its own at the body of its document,
 * outside the Dockview stacking contexts (`createQueryEditor`). Kept here by editor element, so what covers an editor (its
 * query's BigQuery cost prompt) can find them.
 */
const nodes = new Map<HTMLElement, HTMLElement>()

/** Records `node` as the overflow widgets of the editor drawn in `container`; returns the forget. */
export function trackOverflowWidgets(container: HTMLElement, node: HTMLElement): () => void {
  nodes.set(container, node)
  return () => { if (nodes.get(container) === node) nodes.delete(container) }
}

/** The overflow widget nodes of the editors drawn inside `root` now. */
export function overflowWidgetsWithin(root: Element): HTMLElement[] {
  return [...nodes].filter(([container]) => container.isConnected && root.contains(container)).map(([, node]) => node)
}
