let scrollbar: number | undefined
// High contrast swaps the themed scroll bars for the system's, which are thicker, while the app runs.
const forced = typeof matchMedia === 'function' ? matchMedia('(forced-colors: active)') : undefined
forced?.addEventListener?.('change', () => { scrollbar = undefined })
/** Tells when scrollbarSize() may have changed. */
export function onScrollbarSize(changed: () => void): () => void {
  forced?.addEventListener?.('change', changed)
  return () => forced?.removeEventListener?.('change', changed)
}
/** The platform's scroll bar thickness (classic scroll bars take room; overlay ones take none). */
export function scrollbarSize(): number {
  if (scrollbar !== undefined) return scrollbar
  const probe = document.createElement('div')
  probe.style.cssText = 'position:absolute;top:-1000px;width:100px;height:100px;overflow:scroll'
  document.body.append(probe)
  scrollbar = probe.offsetHeight - probe.clientHeight
  probe.remove()
  return scrollbar
}
