import { useLayoutEffect, type RefObject } from 'react'
import { observeResize, windows } from '../core/windows'

export interface ToastBox { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }

const GAP = 8

/**
 * How far to move the toast stack from its place so it covers no popover: up over each one in its way or, where one as
 * tall as the window leaves no room above, to the left of it. In a window with room for neither it goes up as far as it can.
 * With none in its way it keeps its place, also a stack taller than the window.
 */
export function toastOffset(stack: ToastBox, popovers: readonly ToastBox[]): { readonly up: number; readonly left: number } {
  const height = stack.bottom - stack.top
  let bottom = stack.bottom
  for (const popover of [...popovers].sort((a, b) => b.bottom - a.bottom)) {
    if (popover.left < stack.right && popover.right > stack.left && popover.top < bottom && popover.bottom > bottom - height) bottom = popover.top - GAP
  }
  if (bottom - height >= GAP) return { up: stack.bottom - bottom, left: 0 }
  const inColumn = popovers.filter(popover => popover.left < stack.right && popover.right > stack.left)
  if (!inColumn.length) return { up: 0, left: 0 }
  const beside = Math.min(...inColumn.map(popover => popover.left)) - GAP
  if (beside - (stack.right - stack.left) >= GAP) return { up: 0, left: stack.right - beside }
  return { up: Math.max(0, stack.top - GAP), left: 0 }
}

type Placement = 'window' | 'docked'
interface Clearance { readonly popovers: Map<HTMLElement, Placement>; readonly listeners: Set<() => void> }
const clearances = new WeakMap<Document, Clearance>()
function clearanceOf(doc: Document): Clearance {
  let clearance = clearances.get(doc)
  if (!clearance) clearances.set(doc, clearance = { popovers: new Map(), listeners: new Set() })
  return clearance
}

/**
 * While `open`, the toasts of the popover's window stay clear of it. For popovers that open above the status bar, and with `docked` for a
 * question docked in a document, which its panes and their scrolling place. `owner` is what the popover is drawn in: in another one it is
 * another element.
 */
export function useToastClearance(ref: RefObject<HTMLElement | null>, open: boolean, placement: Placement = 'window', owner?: unknown): void {
  useLayoutEffect(() => {
    const popover = ref.current
    if (!open || !popover) return
    let joined: Document | undefined
    const leave = () => {
      if (!joined) return
      clearanceOf(joined).popovers.delete(popover)
      popoverMoved(joined)
      joined = undefined
    }
    // A docked question goes with its document into another window.
    const join = () => {
      const doc = popover.ownerDocument
      if (doc === joined) return
      leave()
      clearanceOf(joined = doc).popovers.set(popover, placement)
      popoverMoved(doc)
    }
    join()
    const adoption = windows.onDidAdopt(join)
    return () => { adoption.dispose(); leave() }
  }, [ref, open, placement, owner])
}

/** A popover's code moved it: a move at its own size, which no observer sees. */
export function popoverMoved(doc: Document): void {
  for (const listener of clearances.get(doc)?.listeners ?? []) listener()
}

// Layout boxes, which an appearing popover's animation does not change; the stack and these popovers are positioned from the window.
const boxOf = (element: HTMLElement): ToastBox => {
  const { offsetLeft: left, offsetTop: top, offsetWidth, offsetHeight } = element
  return { left, top, right: left + offsetWidth, bottom: top + offsetHeight }
}

// A docked question has no such animation, and its offsets count from the pane it is in.
const placeOf = ([element, placement]: readonly [HTMLElement, Placement]): ToastBox => placement === 'docked' ? element.getBoundingClientRect() : boxOf(element)
/** What a docked question is in: one of these changes its size whenever the question moves at its own, but for scrolling. */
function panesOf(element: HTMLElement): HTMLElement[] {
  const panes: HTMLElement[] = []
  for (let pane = element.parentElement; pane; pane = pane.parentElement) panes.push(pane)
  return panes
}

/** Keeps the toast stack clear of the popovers open in its window, also while either changes its size, but still while it is pressed. */
export function keepToastsClear(stack: HTMLElement): () => void {
  const { popovers, listeners } = clearanceOf(stack.ownerDocument), view = stack.ownerDocument.defaultView
  let moved = { up: 0, left: 0 }, held = false, release = 0
  const place = () => {
    if (held) return
    const now = boxOf(stack), rest = { left: now.left + moved.left, right: now.right + moved.left, top: now.top + moved.up, bottom: now.bottom + moved.up }
    moved = toastOffset(rest, [...popovers].map(placeOf))
    stack.style.setProperty('--toast-up', `${moved.up}px`)
    stack.style.setProperty('--toast-left', `${moved.left}px`)
  }
  const docked = () => [...popovers].filter(([, placement]) => placement === 'docked').map(([popover]) => popover)
  const scrolled = () => { if (docked().length) place() }
  // A popover anchored to an item of the status bar goes where the items beside that one push it.
  const watch = () => observeResize([stack, ...popovers.keys(), ...new Set(docked().flatMap(panesOf)), ...popovers.size ? stack.ownerDocument.querySelectorAll('.status-bar > *') : []], place)
  let observer = watch(), watched = [...popovers.keys()]
  const changed = () => {
    if (watched.length !== popovers.size || watched.some(popover => !popovers.has(popover))) { observer.dispose(); observer = watch(); watched = [...popovers.keys()] }
    place()
  }
  // A press closes the popover the stack is raised over: the stack stays under the pointer until the press has made its
  // click, which comes with the release, or for a finger or pen some time after it.
  const pressed = (event: PointerEvent) => {
    if (!event.composedPath().includes(stack)) return
    view?.clearTimeout(release)
    held = true
  }
  const released = (event: PointerEvent) => {
    if (!held) return
    view?.clearTimeout(release)
    release = view?.setTimeout(() => { held = false; place() }, event.pointerType === 'touch' || event.pointerType === 'pen' ? 300 : 0) ?? 0
  }
  listeners.add(changed)
  view?.addEventListener('resize', place)
  view?.addEventListener('scroll', scrolled, true)
  view?.addEventListener('pointerdown', pressed, true)
  for (const type of ['pointerup', 'pointercancel'] as const) view?.addEventListener(type, released, true)
  return () => {
    listeners.delete(changed)
    view?.removeEventListener('resize', place)
    view?.removeEventListener('scroll', scrolled, true)
    view?.removeEventListener('pointerdown', pressed, true)
    for (const type of ['pointerup', 'pointercancel'] as const) view?.removeEventListener(type, released, true)
    view?.clearTimeout(release)
    observer.dispose()
  }
}
