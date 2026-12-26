// The Details flyout lies over the monitor's right side, so a control under it could take the focus where nobody sees it. Tab
// passes over those: the next control in view, or the flyout's own, takes it.
const stops = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]'
/** Half of a control in view, or this much of a wide one (a chart, a grid), shows where the focus is and what is typed. */
const enough = 120

/** Whether `panel`, at the right, leaves too little of `element` in view. */
export function coveredBy(element: Element, panel: Element): boolean {
  if (panel.contains(element)) return false
  const box = element.getBoundingClientRect(), over = panel.getBoundingClientRect()
  return box.right > over.left + 1 && over.left - box.left < Math.min(enough, box.width / 2) && box.bottom > over.top && box.top < over.bottom
}

/** Moves a focus that Tab put on a covered control of `layout` on, the way Tab went. */
export function skipCovered(target: Element, layout: HTMLElement, direction: -1 | 1): void {
  const panel = layout.querySelector('.activity-details'), page = layout.closest('.document-frame') ?? layout
  if (!panel || !coveredBy(target, panel)) return
  const all = [...page.querySelectorAll<HTMLElement>(stops)].filter(element => element.tabIndex >= 0 || element === target)
  const from = all.indexOf(target as HTMLElement)
  if (from < 0) return
  const next = direction === 1 ? all.slice(from + 1) : all.slice(0, from).reverse()
  next.find(element => element.checkVisibility?.({ visibilityProperty: true }) !== false && !coveredBy(element, panel))?.focus()
}
