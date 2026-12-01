/** A visible row captured before a streaming update, for scroll anchoring. */
export interface ScrollAnchor {
  readonly key: string
  readonly offset: number
}

/**
 * Finds the first anchored element whose bottom edge lies below the scroll container's top edge,
 * returning its anchor key and vertical offset relative to the container's top.
 */
export function captureScrollAnchor(container: HTMLElement | null): ScrollAnchor | null {
  if (!container || container.scrollTop <= 0) return null
  const top = container.getBoundingClientRect().top + container.clientTop
  const view = container.ownerDocument?.defaultView
  const elements = container.querySelectorAll<HTMLElement>('[data-anchor-key]')
  for (const element of elements) {
    // Sticky headers stay pinned at container top regardless of scroll position; never anchor to them.
    if (element.style.position === 'sticky' || (view && view.getComputedStyle(element).position === 'sticky')) continue
    const rect = element.getBoundingClientRect()
    if (rect.bottom > top + 0.5 && element.dataset.anchorKey) {
      return { key: element.dataset.anchorKey, offset: rect.top - top }
    }
  }
  return null
}

/**
 * Computes the scrollTop adjustment needed to keep an anchored row steady at its previous visual offset
 * when rows are inserted or expanded above it (for example, an On disk subgroup growing above the viewport).
 */
export function computeScrollAnchorDelta(previousOffset: number, currentOffset: number): number {
  const delta = currentOffset - previousOffset
  return Math.abs(delta) >= 0.5 ? delta : 0
}

/** Applies scroll anchoring after a DOM update if `anchor` is still present in `container`. */
export function applyScrollAnchor(container: HTMLElement | null, anchor: ScrollAnchor | null): number {
  if (!container || !anchor || container.scrollTop <= 0) return 0
  const top = container.getBoundingClientRect().top + container.clientTop
  const elements = container.querySelectorAll<HTMLElement>('[data-anchor-key]')
  for (const element of elements) {
    if (element.dataset.anchorKey === anchor.key) {
      const delta = computeScrollAnchorDelta(anchor.offset, element.getBoundingClientRect().top - top)
      if (delta !== 0) container.scrollTop += delta
      return delta
    }
  }
  return 0
}
