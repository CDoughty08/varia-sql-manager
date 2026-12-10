import { useLayoutEffect, useState, type RefObject } from 'react'
import { isIconId } from '../../../shared/icons'
import { observeResize } from '../core/windows'
import CanvasSelectionOverflow, { type SelectionOverflowItem } from './canvas/CanvasSelectionOverflow'

/** Marks a toolbar button that may fold into the toolbar's More actions menu when the toolbar is too narrow. */
export const overflowItem = { 'data-overflow-item': '' } as const
const overflowedAttribute = 'data-overflowed'
// The More actions button's width, held by a probe while folding when the button is not shown yet.
const triggerWidth = 26

function overflows(bar: HTMLElement): boolean {
  return bar.scrollWidth > bar.clientWidth + 0.5
}

/**
 * Folds the toolbar's marked buttons (`overflowItem`) into a More actions menu, last first, until the rest and the More
 * actions button fit its width; unmarked content (selects, search boxes, status chips) never folds. A folded button
 * stays mounted but not displayed, and its menu item clicks it, so its label, icon, toggle state and disabled state are
 * read from the button. It measures real layout, so a flexible spacer in the toolbar never counts as overflow.
 */
export function fitToolbar(bar: HTMLElement): HTMLElement[] {
  const items = [...bar.querySelectorAll<HTMLElement>('[data-overflow-item]')].filter(item => item.closest('[role="toolbar"], [data-overflow-toolbar]') === bar)
  for (const item of items) item.removeAttribute(overflowedAttribute)
  const slot = bar.querySelector<HTMLElement>('[data-overflow-trigger]') ?? bar
  const trigger = slot === bar ? null : slot.querySelector<HTMLElement>(':scope > button')
  if (trigger) trigger.style.display = 'none'
  const fits = !overflows(bar)
  if (trigger) trigger.style.display = ''
  const folded: HTMLElement[] = []
  if (fits) return folded
  let probe: HTMLElement | undefined
  if (!trigger) {
    probe = bar.ownerDocument.createElement('span')
    probe.style.cssText = `flex: none; width: ${triggerWidth}px`
    slot.append(probe)
  }
  for (let index = items.length - 1; index >= 0 && overflows(bar); index--) {
    items[index]!.setAttribute(overflowedAttribute, '')
    folded.unshift(items[index]!)
  }
  probe?.remove()
  return folded
}

export function overflowMenuItem(element: HTMLElement, index: number): SelectionOverflowItem {
  const icon = element.querySelector<HTMLElement>('[data-icon]')?.dataset.icon
  // A toggle is a button with aria-pressed or a label around a checkbox (clicking the label toggles it).
  const box = element.querySelector<HTMLInputElement>('input[type="checkbox"]')
  const pressed = box ? String(box.checked) : element.getAttribute('aria-pressed')
  const text = element.getAttribute('aria-label') || box?.getAttribute('aria-label') || element.textContent?.replace(/\s+/g, ' ').trim() || 'Action'
  return {
    id: `${index}:${text}`,
    label: text,
    icon: icon && isIconId(icon) ? icon : undefined,
    disabled: box ? box.disabled : element instanceof HTMLButtonElement ? element.disabled : element.getAttribute('aria-disabled') === 'true',
    title: element.title || undefined,
    checked: pressed === null ? undefined : pressed === 'true',
    onSelect: () => element.click()
  }
}

/**
 * The More actions button for a toolbar whose marked buttons fold when it is too narrow. Place it last in the toolbar.
 * It refits whenever the toolbar resizes and after every render of its owner, which may change a button's label.
 */
export default function ToolbarOverflow({ bar }: { readonly bar: RefObject<HTMLElement | null> }) {
  const [folded, setFolded] = useState<readonly HTMLElement[]>([])
  const [version, setVersion] = useState(0)
  useLayoutEffect(() => {
    const element = bar.current
    if (!element) return
    const next = fitToolbar(element)
    setFolded(previous => previous.length === next.length && previous.every((item, index) => item === next[index]) ? previous : next)
  })
  useLayoutEffect(() => {
    const element = bar.current
    if (!element) return
    const observer = observeResize(element, () => setVersion(value => value + 1))
    return () => observer.dispose()
  }, [bar])
  const items = folded.map(overflowMenuItem)
  return <span className="ssis-toolbar-overflow" data-overflow-trigger="">
    <CanvasSelectionOverflow selectionKey={`overflow:${version}:${folded.length}`} items={items} />
  </span>
}
