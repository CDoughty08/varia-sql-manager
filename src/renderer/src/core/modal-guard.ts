import { isElement } from './focus'
import type { Disposable } from './types'
import { observeModalMutations, type WatchModalsOptions } from './windows'

const modalSelector = '[aria-modal="true"]'
const focusable = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'

const isInert = (element: HTMLElement): boolean => element.inert === true || element.hasAttribute('inert')
const setInert = (element: HTMLElement, value: boolean): void => {
  element.inert = value
  if (value) element.setAttribute('inert', '')
  else element.removeAttribute('inert')
}

const topModalIn = (doc: Document): HTMLElement | undefined => {
  const list = doc.querySelectorAll(modalSelector)
  for (let index = list.length - 1; index >= 0; index--) {
    const candidate = list[index]
    if (isElement(candidate) && !candidate.closest('[data-workspace-hidden="true"]')) return candidate
  }
  return undefined
}

/**
 * Surfaces allowed to receive pointer/keyboard focus while `topModal` is active: the topmost modal itself, context
 * menus in `.menu-layer` (which open over dialog inputs), Monaco `.editor-overflow-widgets` when `topModal` hosts a
 * Monaco editor, and `.time-picker` popovers belonging to `topModal` (in its backdrop or portaled to `body` in a dialog window).
 */
const allowedInModal = (topModal: HTMLElement, target: Element): boolean => {
  if (topModal.contains(target) || target.closest('.menu-layer')) return true
  if (target.closest('.editor-overflow-widgets')) return !!topModal.querySelector('.monaco-editor')
  if (target.closest('.time-picker')) {
    const backdrop = topModal.closest('.modal-backdrop')
    return backdrop ? backdrop.contains(target) : !!topModal.querySelector('.time-field')
  }
  return false
}

function focusModal(modal: HTMLElement): void {
  if (modal.hasAttribute('tabindex')) {
    modal.focus({ preventScroll: true })
    if (modal.ownerDocument.activeElement === modal) return
  }
  const first = modal.querySelector(focusable)
  if (isElement(first)) first.focus({ preventScroll: true })
  else modal.focus({ preventScroll: true })
}

interface PendingFocusReturn {
  readonly element: HTMLElement | null
  readonly callback: () => void
  readonly frame: number
}

interface GuardHandle {
  sync(): void
  afterUninert(element: HTMLElement | null, callback: () => void): void
}

const guards = new WeakMap<Document, GuardHandle>()

/** Synchronously updates background `inert` state for `doc` if `guardModals` is active on it. */
export function syncModalInert(doc: Document | null | undefined): void {
  if (doc) guards.get(doc)?.sync()
}

/**
 * Runs `callback` once `element` (or the background workbench when `element` is null) is no longer blocked by an
 * `inert` modal guard, synchronously if already unblocked or right after the closing modal leaves the DOM.
 */
export function afterModalUninerts(doc: Document | null | undefined, element: HTMLElement | null, callback: () => void): void {
  const guard = doc ? guards.get(doc) : undefined
  if (!guard) { callback(); return }
  guard.afterUninert(element, callback)
}

/**
 * Guards in-window modal dialogs in `doc`:
 * 1. Marks non-modal background workbench surfaces `inert` while any `[aria-modal="true"]` is open (leaving
 *    `.menu-layer` interactive so context menus over dialog inputs keep working), blocking Tab/Shift+Tab and AT
 *    navigation from reaching the workbench behind the backdrop.
 * 2. In capture phase, prevents `.modal-backdrop` / outside `pointerdown` from dropping focus to `document.body`,
 *    returns stray `focusin` to the topmost modal, and recovers focus on `focusout` when a focused control inside
 *    the modal becomes disabled or unmounts.
 */
export interface ModalGuard extends Disposable {
  setRoots(options?: WatchModalsOptions): void
}

export function guardModals(doc: Document, options?: WatchModalsOptions): ModalGuard {
  const view = doc.defaultView
  const inerted = new Set<HTMLElement>()
  const pendingReturns: PendingFocusReturn[] = []
  let refocusing = false
  let focusOutFrame = 0

  const cancelPending = (entry: PendingFocusReturn) => {
    if (entry.frame && view) view.cancelAnimationFrame(entry.frame)
    const index = pendingReturns.indexOf(entry)
    if (index >= 0) pendingReturns.splice(index, 1)
  }

  const syncInert = () => {
    const topModal = topModalIn(doc)
    const wanted = new Set<HTMLElement>()
    if (topModal) {
      const app = doc.querySelector('.app')
      const root = isElement(app) ? app : doc.body
      const topBackdrop = topModal.closest<HTMLElement>('.modal-backdrop')
      const modalLayer = topBackdrop ?? topModal
      const topHasMonaco = !!topModal.querySelector('.monaco-editor')
      const topHasBodyTimePicker = !topBackdrop && !!topModal.querySelector('.time-field')
      const keepInteractive = (element: HTMLElement) =>
        element === topModal
        || element === modalLayer
        || element.contains(topModal)
        || element.matches('.menu-layer')
        || !!element.querySelector('.menu-layer')
        || (topHasMonaco && (element.matches('.editor-overflow-widgets') || !!element.querySelector('.editor-overflow-widgets')))
        || (topHasBodyTimePicker && (element.matches('.time-picker') || !!element.querySelector('.time-picker')))
      if (root) {
        // Inline modal nested inside `root` (e.g. inside `.app` or a dialog window): walk up ancestor siblings so
        // siblings at every nesting level behind the modal stay inert while `.menu-layer` and the modal stay interactive.
        if (root.contains(modalLayer) && modalLayer !== root) {
          let current: HTMLElement | null = modalLayer
          while (current && current !== root) {
            const parent: HTMLElement | null = current.parentElement
            if (!parent) break
            for (const sibling of Array.from(parent.children)) {
              if (!isElement(sibling) || sibling === current || keepInteractive(sibling)) continue
              wanted.add(sibling)
            }
            current = parent
          }
        } else if (modalLayer !== root) {
          for (const child of Array.from(root.children)) {
            if (!isElement(child) || keepInteractive(child)) continue
            wanted.add(child)
          }
        }
      }
      // Stacked portals in document.body (e.g. a SubDialog over another SubDialog): keep only the topmost active.
      if (root !== doc.body && doc.body) {
        for (const child of Array.from(doc.body.children)) {
          if (!isElement(child) || !child.matches('.modal-backdrop, .modal-portal')) continue
          if (keepInteractive(child)) continue
          wanted.add(child)
        }
      }
    }
    for (const element of [...inerted]) {
      if (!wanted.has(element)) {
        if (element.isConnected) setInert(element, false)
        inerted.delete(element)
      }
    }
    for (const element of wanted) {
      if (inerted.has(element) || isInert(element)) continue
      setInert(element, true)
      inerted.add(element)
    }
    if (pendingReturns.length) {
      for (const entry of [...pendingReturns]) {
        const ready = entry.element ? !entry.element.closest('[inert]') : !topModal
        if (!ready) continue
        cancelPending(entry)
        entry.callback()
      }
    }
  }

  const afterUninert = (element: HTMLElement | null, callback: () => void) => {
    syncInert()
    const ready = element ? !element.closest('[inert]') : !topModalIn(doc)
    if (ready) { callback(); return }
    const entry: PendingFocusReturn = {
      element,
      callback,
      frame: view ? view.requestAnimationFrame(() => {
        cancelPending(entry)
        syncInert()
        if (entry.element ? !entry.element.closest('[inert]') : !topModalIn(doc)) entry.callback()
      }) : 0
    }
    pendingReturns.push(entry)
  }

  const onPointerDown = (event: Event) => {
    const topModal = topModalIn(doc)
    if (!topModal) return
    const target = event.target
    if (!isElement(target) || allowedInModal(topModal, target)) return
    event.preventDefault()
    const active = doc.activeElement
    if (!isElement(active) || !allowedInModal(topModal, active)) {
      refocusing = true
      try { focusModal(topModal) } finally { refocusing = false }
    }
  }

  const onFocusIn = (event: Event) => {
    if (refocusing) return
    const topModal = topModalIn(doc)
    if (!topModal) return
    const target = event.target
    if (!isElement(target) || allowedInModal(topModal, target)) return
    refocusing = true
    try { focusModal(topModal) } finally { refocusing = false }
  }

  const onFocusOut = (event: Event) => {
    const focusEvent = event as FocusEvent
    if (focusEvent.relatedTarget || !view) return
    if (!topModalIn(doc)) return
    if (focusOutFrame) view.cancelAnimationFrame(focusOutFrame)
    focusOutFrame = view.requestAnimationFrame(() => {
      focusOutFrame = 0
      const topModal = topModalIn(doc)
      if (!topModal || !topModal.isConnected) return
      if (doc.hasFocus && !doc.hasFocus()) return
      const active = doc.activeElement
      if (isElement(active) && active !== doc.body && allowedInModal(topModal, active)) return
      refocusing = true
      try { focusModal(topModal) } finally { refocusing = false }
    })
  }

  const handle: GuardHandle = { sync: syncInert, afterUninert }
  guards.set(doc, handle)
  syncInert()

  const modalObserver = observeModalMutations(doc, syncInert, options, () => inerted.size > 0)

  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  return {
    setRoots: next => {
      modalObserver.setRoots(next)
      syncInert()
    },
    dispose: () => {
      if (guards.get(doc) === handle) guards.delete(doc)
      modalObserver.dispose()
      if (focusOutFrame && view) view.cancelAnimationFrame(focusOutFrame)
      for (const entry of [...pendingReturns]) cancelPending(entry)
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('focusout', onFocusOut, true)
      for (const element of inerted) if (element.isConnected) setInert(element, false)
      inerted.clear()
    }
  }
}
