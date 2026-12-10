import { useLayoutEffect, useRef, useState } from 'react'
import type { Disposable } from '../core/types'
import { isIconId } from '../../../shared/icons'
import { observeResize } from '../core/windows'
import CanvasSelectionOverflow, { type SelectionOverflowItem } from './canvas/CanvasSelectionOverflow'

/** Marks a toolbar button that may fold into the toolbar's More actions menu when the toolbar is too narrow. */
export const overflowItem = { 'data-overflow-item': '' } as const
const overflowedAttribute = 'data-overflowed'
// The More actions button's width (an icon button is --varia-control square), held by a probe while folding when the
// button is not shown yet.
const triggerWidth = (bar: HTMLElement) => Number.parseFloat(bar.ownerDocument.defaultView?.getComputedStyle(bar).getPropertyValue('--varia-control') ?? '') || 26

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
    probe.style.cssText = `flex: none; width: ${triggerWidth(bar)}px`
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
  // Count badges (Problems, Output) say what an aria-label leaves out; their titles read best ("2 errors").
  const badges = element.hasAttribute('aria-label') ? [...element.querySelectorAll<HTMLElement>('.ssis-sub-tab-count')].map(badge => badge.title || badge.textContent?.trim() || '').filter(Boolean) : []
  const label = badges.length ? `${text} (${badges.join(', ')})` : text
  return {
    id: `${index}:${label}`,
    label,
    icon: icon && isIconId(icon) ? icon : undefined,
    disabled: box ? box.disabled : element instanceof HTMLButtonElement ? element.disabled : element.getAttribute('aria-disabled') === 'true',
    title: element.title || undefined,
    checked: pressed === null ? undefined : pressed === 'true',
    onSelect: () => element.click()
  }
}

interface Folded { readonly elements: readonly HTMLElement[]; readonly items: readonly SelectionOverflowItem[]; readonly signature: string; readonly generation: number }
const signatureOf = (items: readonly SelectionOverflowItem[]) => JSON.stringify(items.map(({ onSelect: _, ...rest }) => rest))
// What a toolbar's render can change that moves its width or a folded item's menu entry. Not data-overflowed or style,
// which the fit itself writes.
const watchedAttributes = ['aria-pressed', 'aria-label', 'aria-disabled', 'disabled', 'title', 'class', 'data-icon', 'checked', 'hidden']

/**
 * The More actions button for the toolbar it is in (its closest role="toolbar" or data-overflow-toolbar ancestor), whose
 * marked buttons fold when it is too narrow. Place it last in the toolbar.
 * It refits when the toolbar or a marked button resizes and when the toolbar's content changes, and reads the folded
 * buttons' menu entries after they commit, so an entry shows the button's current state.
 */
export default function ToolbarOverflow() {
  const [folded, setFolded] = useState<Folded>({ elements: [], items: [], signature: '[]', generation: 0 })
  const refocus = useRef(false)
  // The toolbar is found from the slot: a parent's ref is attached only after this layout effect runs.
  const slot = useRef<HTMLSpanElement | null>(null)
  const bar = () => slot.current?.parentElement?.closest<HTMLElement>('[role="toolbar"], [data-overflow-toolbar]') ?? null
  useLayoutEffect(() => {
    const element = bar()
    if (!element) return
    let resize: Disposable | undefined, observed: readonly Element[] = []
    const fit = () => {
      const active = element.ownerDocument.activeElement
      const elements = fitToolbar(element)
      if (active && elements.some(item => item.contains(active))) refocus.current = true
      const items = elements.map(overflowMenuItem), signature = signatureOf(items)
      setFolded(previous => {
        const same = previous.elements.length === elements.length && previous.elements.every((item, index) => item === elements[index])
        if (same && previous.signature === signature) return previous
        // A change of which buttons fold closes an open menu; a change of state only refreshes its entries.
        return { elements, items, signature, generation: same ? previous.generation : previous.generation + 1 }
      })
      const marked = [element, ...element.querySelectorAll('[data-overflow-item]')]
      if (marked.length !== observed.length || marked.some((item, index) => item !== observed[index])) {
        observed = marked
        resize?.dispose()
        resize = observeResize(marked, fit)
      }
    }
    const view = element.ownerDocument.defaultView
    const mutations = view && typeof view.MutationObserver === 'function' ? new view.MutationObserver(() => { fit(); mutations?.takeRecords() }) : undefined
    mutations?.observe(element, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: watchedAttributes })
    fit()
    // The fit's own probe and attribute writes are not content changes.
    mutations?.takeRecords()
    return () => { mutations?.disconnect(); resize?.dispose() }
  }, [])
  useLayoutEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    slot.current?.querySelector<HTMLElement>(':scope > button')?.focus({ preventScroll: true })
  }, [folded])
  return <span ref={slot} className="ssis-toolbar-overflow" data-overflow-trigger="">
    <CanvasSelectionOverflow selectionKey={`overflow:${folded.generation}`} items={folded.items} />
  </span>
}
