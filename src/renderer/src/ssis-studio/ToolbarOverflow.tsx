import { useLayoutEffect, useRef, useState } from 'react'
import type { Disposable } from '../core/types'
import { isIconId } from '../../../shared/icons'
import { observeResize, windows } from '../core/windows'
import CanvasSelectionOverflow, { type SelectionOverflowItem } from './canvas/CanvasSelectionOverflow'

/** Marks a toolbar button that may fold into the toolbar's More actions menu when the toolbar is too narrow. */
export const overflowItem = { 'data-overflow-item': '' } as const
/** Marks the toolbar's main button, its first: rows of choices become lists before it folds. */
export const overflowMainItem = { 'data-overflow-item': 'main' } as const
/** Marks a toolbar text that may be cut short, and goes entirely where less than a word of it would fit. */
export const overflowText = { 'data-overflow-text': '' } as const
/** Marks a label its toolbar takes away before it folds any button: all of step 1 first, then of step 2 and so on, until the rest fit. */
export const overflowLabel = (step: 1 | 2 | 3 | 4) => ({ 'data-overflow-label': step })
/** Marks a text that says more than a button would: its toolbar takes it away only when every button is folded and the rest still does not fit, and then gives buttons their place back. */
export const overflowLastLabel = { 'data-overflow-label': 'last' } as const
/** Marks a figure ("Total: 1.2s"), which its toolbar shows whole or not at all, the last one going first: cut short, it would lose its value. */
export const overflowFigure = { 'data-overflow-text': 'whole' } as const
const shortestText = 56
const overflowedAttribute = 'data-overflowed'
// The More actions button's width (an icon button is --varia-control square), held by a probe while folding when the
// button is not shown yet.
const triggerWidth = (bar: HTMLElement) => Number.parseFloat(bar.ownerDocument.defaultView?.getComputedStyle(bar).getPropertyValue('--varia-control') ?? '') || 26

/** Where the last thing in the toolbar's row ends. A display: contents wrapper counts by its children; what is hidden or out of the row does not count. */
function contentEnd(parent: HTMLElement, view: Window): number {
  return Math.max(-Infinity, ...[...parent.children].map(child => {
    const style = view.getComputedStyle(child)
    if (style.display === 'contents') return contentEnd(child as HTMLElement, view)
    if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') return -Infinity
    return child.getBoundingClientRect().right + (Number.parseFloat(style.marginRight) || 0)
  }))
}

function overflows(bar: HTMLElement): boolean {
  if (bar.scrollWidth > bar.clientWidth + 0.5) return true
  // scrollWidth is silent about content that has only used up the toolbar's end padding.
  const view = bar.ownerDocument.defaultView
  if (!view) return false
  const style = view.getComputedStyle(bar), px = (value: string) => Number.parseFloat(value) || 0
  return contentEnd(bar, view) > bar.getBoundingClientRect().right - px(style.borderRightWidth) - px(style.paddingRight) + 0.5
}

/** Takes marked texts out that have less than a word's room, the narrowest first, and figures that are cut, the last first, as each one gives its room to the rest. Says whether any went. */
function dropShortTexts(bar: HTMLElement): boolean {
  const texts = [...bar.querySelectorAll<HTMLElement>('[data-overflow-text]')].filter(text => text.closest('[role="toolbar"], [data-overflow-toolbar]') === bar)
  const whole = (text: HTMLElement) => text.dataset.overflowText === 'whole'
  for (let dropped = false; ; dropped = true) {
    const short = texts.filter(text => !text.hasAttribute(overflowedAttribute) && text.clientWidth < (whole(text) ? text.scrollWidth : Math.min(text.scrollWidth, shortestText)))
    if (short.length === 0) return dropped
    short.reduce((least, text) => whole(text) || text.clientWidth <= least.clientWidth ? text : least).setAttribute(overflowedAttribute, '')
  }
}

const choicesOf = (bar: HTMLElement) => [...bar.querySelectorAll<HTMLElement>('[data-overflow-choice]')].filter(choice => choice.closest('[role="toolbar"], [data-overflow-toolbar]') === bar)

const labelsOf = (bar: HTMLElement) => [...bar.querySelectorAll<HTMLElement>('[data-overflow-label]')].filter(label => label.closest('[role="toolbar"], [data-overflow-toolbar]') === bar)
const isLast = (label: HTMLElement) => label.dataset.overflowLabel === 'last'

/** Takes marked labels out, a step at a time, until the toolbar fits. */
function dropLabels(bar: HTMLElement): void {
  const labels = labelsOf(bar).filter(label => !isLast(label))
  for (const step of [...new Set(labels.map(label => Number(label.dataset.overflowLabel)))].sort((a, b) => a - b)) {
    if (!overflows(bar)) return
    for (const label of labels) if (Number(label.dataset.overflowLabel) === step) label.setAttribute(overflowedAttribute, '')
  }
}

/**
 * Folds the toolbar's marked buttons (`overflowItem`) into a More actions menu, last first, until the rest and the More
 * actions button fit its width; unmarked content (selects, search boxes, status chips) never folds. A folded button
 * stays mounted but not displayed, and its menu item clicks it, so its label, icon, toggle state and disabled state are
 * read from the button. It measures real layout, so a flexible spacer in the toolbar never counts as overflow.
 * Marked labels (`overflowLabel`) go before any button folds, so a button keeps its icon in the toolbar as long as it can.
 * What a button needs to stay goes that way, never by a style for a toolbar with every button folded: that would leave a gap as wide as the button.
 * Marked text (`overflowText`) with room for less than a word goes first, leaving no gap where it was.
 * A row of choices (`BarChoice`) becomes a list only when every button is folded (`overflowMainItem` with them), and then gives buttons their place back. So do the last labels (`overflowLastLabel`), after the choices.
 * `keepTrigger`: the menu has actions of its own, so its button is there whether or not anything folds.
 */
export function fitToolbar(bar: HTMLElement, keepTrigger = false): HTMLElement[] {
  const items = [...bar.querySelectorAll<HTMLElement>('[data-overflow-item]')].filter(item => item.closest('[role="toolbar"], [data-overflow-toolbar]') === bar)
  // Every folded element, marked or not: React may reuse a folded button's node for an unmarked one, which would keep
  // the attribute and stay hidden.
  for (const item of bar.querySelectorAll('[data-overflowed]')) if (item.closest('[role="toolbar"], [data-overflow-toolbar]') === bar) item.removeAttribute(overflowedAttribute)
  const slot = [...bar.querySelectorAll<HTMLElement>('[data-overflow-trigger]')].find(item => item.closest('[role="toolbar"], [data-overflow-toolbar]') === bar) ?? bar
  const trigger = slot === bar ? null : slot.querySelector<HTMLElement>(':scope > button')
  if (trigger && !keepTrigger) trigger.style.display = 'none'
  dropLabels(bar)
  dropShortTexts(bar)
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
  const fold = () => {
    for (const item of folded.splice(0)) item.removeAttribute(overflowedAttribute)
    for (let index = items.length - 1; index >= 0 && overflows(bar); index--) {
      items[index]!.setAttribute(overflowedAttribute, '')
      folded.unshift(items[index]!)
    }
  }
  fold()
  const main = items.find(item => item.dataset.overflowItem === 'main')
  for (const choice of choicesOf(bar).reverse()) {
    if (!overflows(bar) && !main?.hasAttribute(overflowedAttribute)) break
    choice.setAttribute(overflowedAttribute, '')
    fold()
  }
  // A figure that is cut has no room either: it would go before the last labels did.
  const cut = () => [...bar.querySelectorAll<HTMLElement>('[data-overflow-text="whole"]')].some(figure => figure.closest('[role="toolbar"], [data-overflow-toolbar]') === bar && figure.clientWidth < figure.scrollWidth)
  const last = labelsOf(bar).filter(isLast)
  if (last.length > 0 && folded.length === items.length && (overflows(bar) || cut())) {
    for (const label of last) label.setAttribute(overflowedAttribute, '')
    fold()
  }
  // A toolbar may keep its texts whole until every button is folded. One that goes then may leave room for a button.
  if (folded.length === items.length && dropShortTexts(bar)) fold()
  probe?.remove()
  return folded
}

export function overflowMenuItem(element: HTMLElement, index: number): SelectionOverflowItem {
  const icon = element.querySelector<HTMLElement>('[data-icon]')?.dataset.icon
  // A toggle is a button with aria-pressed or a label around a checkbox (clicking the label toggles it).
  const box = element.querySelector<HTMLInputElement>('input[type="checkbox"]')
  const pressed = box ? String(box.checked) : element.getAttribute('aria-pressed')
  const badgeElements = [...element.querySelectorAll<HTMLElement>('.ssis-sub-tab-count')]
  // The visible text without its count badges, which follow it with no space between ("Data Viewers2").
  const visible = () => {
    const copy = element.cloneNode(true) as HTMLElement
    for (const badge of copy.querySelectorAll('.ssis-sub-tab-count')) badge.remove()
    return copy.textContent?.replace(/\s+/g, ' ').trim()
  }
  const text = element.getAttribute('aria-label') || box?.getAttribute('aria-label') || visible() || 'Action'
  // Count badges (Problems, Output, Data Viewers) read best by their titles ("2 errors").
  const badges = badgeElements.map(badge => badge.title || badge.textContent?.trim() || '').filter(Boolean)
  const label = badges.length ? `${text} (${badges.join(', ')})` : text
  return {
    // By position, not label: a count in the label changes while the menu is open, and a new key would drop focus.
    id: String(index),
    label,
    icon: icon && isIconId(icon) ? icon : undefined,
    disabled: box ? box.disabled : element instanceof HTMLButtonElement ? element.disabled : element.getAttribute('aria-disabled') === 'true',
    title: element.title || undefined,
    checked: pressed === null ? undefined : pressed === 'true',
    onSelect: () => element.click()
  }
}

interface Folded { readonly elements: readonly HTMLElement[]; readonly items: readonly SelectionOverflowItem[]; readonly signature: string; readonly generation: number }
const noItems: readonly SelectionOverflowItem[] = []
const signatureOf = (items: readonly SelectionOverflowItem[]) => JSON.stringify(items.map(({ onSelect: _, ...rest }) => rest))
// What a toolbar's render can change that moves its width or a folded item's menu entry. Not data-overflowed or style,
// which the fit itself writes.
const watchedAttributes = ['aria-pressed', 'aria-label', 'aria-disabled', 'disabled', 'title', 'class', 'data-icon', 'hidden']

/**
 * The More actions button for the toolbar it is in (its closest role="toolbar" or data-overflow-toolbar ancestor), whose
 * marked buttons fold when it is too narrow. Place it last in the toolbar.
 * It refits when the toolbar or a marked button resizes and when the toolbar's content changes, and reads the folded
 * buttons' menu entries after they commit, so an entry shows the button's current state.
 * `items` are actions that are only ever in the menu, after the folded ones; `selectionKey` closes the menu when what
 * they act on changes.
 */
export default function ToolbarOverflow({ items: own = noItems, selectionKey = '' }: { readonly items?: readonly SelectionOverflowItem[]; readonly selectionKey?: string }) {
  const [folded, setFolded] = useState<Folded>({ elements: [], items: [], signature: '[]', generation: 0 })
  // What to focus once the folded set commits: the trigger when a focused button folds, or the last button to unfold
  // when the trigger holding focus goes away because everything fits again.
  const refocus = useRef<'trigger' | readonly HTMLElement[] | undefined>(undefined)
  // The folded button last chosen from the menu, which keeps focus if it unfolds.
  const chosen = useRef<HTMLElement | undefined>(undefined)
  // The toolbar is found from the slot: a parent's ref is attached only after this layout effect runs.
  const slot = useRef<HTMLSpanElement | null>(null)
  const keepTrigger = useRef(false)
  keepTrigger.current = own.length > 0
  const bar = () => slot.current?.parentElement?.closest<HTMLElement>('[role="toolbar"], [data-overflow-toolbar]') ?? null
  useLayoutEffect(() => {
    const element = bar()
    if (!element) return
    let resize: Disposable | undefined, observed: readonly Element[] = [], previous: readonly HTMLElement[] = []
    const fit = () => {
      const active = element.ownerDocument.activeElement
      const trigger = slot.current?.querySelector<HTMLElement>(':scope > button')
      // Focus in the open menu (a portal, outside the slot) belongs to the trigger too.
      const menuFocused = !!active && trigger?.getAttribute('aria-expanded') === 'true' && !!active.closest('[role="menu"]')
      const triggerFocused = !!active && (!!slot.current?.contains(active) || menuFocused)
      const elements = fitToolbar(element, keepTrigger.current)
      // The row of a choice and its list stand in for each other, so focus goes from one to the other.
      for (const choice of choicesOf(element)) {
        const list = choice.nextElementSibling
        if (choice.hasAttribute(overflowedAttribute) ? choice.contains(active) : active === list)
          (choice.hasAttribute(overflowedAttribute) ? list as HTMLElement | null : choice.querySelector<HTMLElement>('[aria-selected="true"], [aria-checked="true"]'))?.focus()
      }
      const sameSet = elements.length === previous.length && elements.every((item, index) => item === previous[index])
      if (active && elements.some(item => item.contains(active))) refocus.current = 'trigger'
      else if (triggerFocused && !keepTrigger.current && elements.length === 0 && previous.length) refocus.current = previous
      // A new folded set closes the menu; keep the keyboard on More actions rather than the page.
      else if (menuFocused && !sameSet) refocus.current = 'trigger'
      previous = elements
      const items = elements.map((item, index) => {
        const entry = overflowMenuItem(item, index)
        return { ...entry, onSelect: () => { chosen.current = item; entry.onSelect() } }
      })
      const signature = signatureOf(items)
      setFolded(last => {
        const same = last.elements.length === elements.length && last.elements.every((item, index) => item === elements[index])
        if (same && last.signature === signature) return last
        // A change of which buttons fold closes an open menu; a change of state only refreshes its entries.
        return { elements, items, signature, generation: same ? last.generation : last.generation + 1 }
      })
      // A bar as wide as its content does not resize when it gets room to unfold; what holds it does.
      const marked = [element, ...(element.parentElement ? [element.parentElement] : []), ...[...element.querySelectorAll('[data-overflow-item]')].filter(item => item.closest('[role="toolbar"], [data-overflow-toolbar]') === element)]
      if (marked.length !== observed.length || marked.some((item, index) => item !== observed[index])) {
        observed = marked
        resize?.dispose()
        resize = observeResize(marked, fit)
      }
    }
    // Text that changes without changing its width (the run timer ticking) needs no refit; widths seen last are kept.
    const widths = new WeakMap<Element, number>()
    const changed = (records: readonly MutationRecord[]) => records.some(record => {
      // A tooltip has no width; only a folded item's shows, in the menu.
      if (record.attributeName === 'title') return !!(record.target as Element).closest('[data-overflow-item]')
      if (record.type !== 'characterData') return true
      const owner = record.target.parentElement
      if (!owner || owner.closest('[data-overflow-item]')) return true
      const width = owner.getBoundingClientRect().width, seen = widths.get(owner)
      widths.set(owner, width)
      return seen === undefined || seen !== width
    })
    let mutations: MutationObserver | undefined
    // An observer belongs to its window: bind it again when the toolbar moves between windows (popouts).
    const bind = () => {
      mutations?.disconnect()
      const view = element.ownerDocument.defaultView
      if (!view || typeof view.MutationObserver !== 'function') { mutations = undefined; return }
      const observer: MutationObserver = new view.MutationObserver(records => { if (changed(records)) { fit(); observer.takeRecords() } })
      observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: watchedAttributes })
      mutations = observer
    }
    bind()
    const adoption = windows.onDidAdopt(() => { bind(); fit(); mutations?.takeRecords() })
    // A checkbox's checked state is a property, not an attribute, so no mutation reports it.
    const onChange = () => { fit(); mutations?.takeRecords() }
    element.addEventListener('change', onChange, true)
    fit()
    // The fit's own probe and attribute writes are not content changes.
    mutations?.takeRecords()
    return () => { mutations?.disconnect(); resize?.dispose(); adoption.dispose(); element.removeEventListener('change', onChange, true) }
  }, [])
  useLayoutEffect(() => {
    const target = refocus.current
    if (!target) return
    refocus.current = undefined
    if (target === 'trigger') { slot.current?.querySelector<HTMLElement>(':scope > button')?.focus({ preventScroll: true }); return }
    // The action just chosen may have removed or disabled the buttons that unfolded: take the last one that can still be
    // focused, else the toolbar's last enabled control.
    const focusable = (element: HTMLElement) => element.isConnected && !element.closest('[data-overflowed], [hidden]') && !element.matches(':disabled')
    const controls = target.map(item => item.querySelector<HTMLElement>('input') ?? item)
    const toolbar = slot.current?.parentElement?.closest<HTMLElement>('[role="toolbar"], [data-overflow-toolbar]')
    const fallback = toolbar ? [...toolbar.querySelectorAll<HTMLElement>('button, input, select')] : []
    const picked = chosen.current && target.includes(chosen.current) ? [chosen.current.querySelector<HTMLElement>('input') ?? chosen.current] : []
    chosen.current = undefined
    ;(picked.find(focusable) ?? controls.findLast(focusable) ?? fallback.findLast(focusable))?.focus({ preventScroll: true })
  }, [folded])
  return <span ref={slot} className="ssis-toolbar-overflow" data-overflow-trigger="">
    <CanvasSelectionOverflow selectionKey={`overflow:${selectionKey}:${folded.generation}`} items={own.length ? [...folded.items, ...own] : folded.items} />
  </span>
}
