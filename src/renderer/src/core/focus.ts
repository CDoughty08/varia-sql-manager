import { dialogWindowKind } from '../../../shared/popouts'
import type { DocumentService } from '../services/documents'
import { modalOpen, openModal, transientSurfaces as transient } from './modal'
import { afterModalUninerts } from './modal-guard'
import { mainDocument, windows } from './windows'

/** Where focus was before a menu or the quick input took it, and how to return there; the DOM version is `domFocusAdapter`. */
export interface FocusAdapter { capture(): unknown; restore(target: unknown): void }

let givingBack = false, arrivedLate: Event | undefined
/** Whether this `focusin` is focus that a menu, the quick input or a dialog gives back as it closes: the user moved it nowhere. */
export const focusGivenBack = (event: Event): boolean => givingBack || event === arrivedLate
function giveBack(element: HTMLElement, options?: FocusOptions): void {
  const outer = givingBack, doc = element.ownerDocument
  givingBack = true
  try { element.focus(options) } finally { givingBack = outer }
  if (doc.hasFocus?.() !== false || doc.activeElement !== element) return
  // A window the OS has not focused yet sends its `focusin` when it is: that one, unless the user or another focus comes first.
  const input = windows.inputRevision
  doc.addEventListener('focusin', event => { if (event.target === element && input === windows.inputRevision) arrivedLate = event }, { capture: true, once: true })
}

/**
 * Returns focus to the element that had it before the quick input or a menu opened, so the chosen command (Undo, Find,
 * Cut) acts on it. When that element is gone, cannot take focus (hidden with its query), or is inside a dialog that is
 * no longer the open one, the active document (the query editor, or a table designer) gets focus instead, unless a dialog is open. A menubar
 * button or menu item gives focus up first: once the menus have closed, nothing acts on its keys, and a document that takes
 * the focus on the next frame would leave it there (`focusHeld`).
 */
export function domFocusAdapter(
  documents: Pick<DocumentService, 'getSnapshot' | 'focusActive'> & Partial<Pick<DocumentService, 'editorOf'>>,
  isActiveInWindow?: (activeId: string) => boolean
): FocusAdapter {
  return {
    // In the window the user is in: a popout's focused element is in its own document.
    capture: () => {
      const element = windows.activeElement()
      return isElement(element) && element !== element.ownerDocument.body && !element.closest(transient) ? element : undefined
    },
    restore: target => {
      const topModalOf = (doc: Document | null | undefined) => {
        const list = doc?.querySelectorAll?.('[aria-modal="true"]')
        return list?.length ? list[list.length - 1] : undefined
      }
      const mainModal = topModalOf(mainDocument())
      if (isElement(target) && target !== target.ownerDocument.body && target.isConnected && !target.ownerDocument.defaultView?.closed) {
        const modal = target.closest('[aria-modal="true"]')
        const open = topModalOf(target.ownerDocument) ?? mainModal ?? openModal()
        if (modal ? modal === open : !open) {
          focusWindowOf(target)
          giveBack(target, { preventScroll: true })
          if (target.ownerDocument.activeElement === target) return
        }
      }
      // The active document: the query editor, or a table designer's grid (never behind an open modal over Main or a
      // query popout; modeless DialogWindows only block while active via modalOpen()). Only fall back when the active
      // window is SQL Workbench and the active document lives in that same OS window so closing a menu never raises
      // another OS window over the user.
      const anyModal = !!mainModal || modalOpen() || windows.all().some(view => !dialogWindowKind(view.name ?? '') && !!topModalOf(view.document))
      const activeView = windows.active()
      const sqlWorkspaceActive = !windows.hasMainWorkspace() || windows.activeWorkspace() === 'sql'
      const activeId = documents.getSnapshot().activeId
      const activeEditorView = activeId ? documents.editorOf?.(activeId)?.getContainerDomNode?.()?.ownerDocument?.defaultView : undefined
      const sameWindow = isActiveInWindow
        ? (!activeId || isActiveInWindow(activeId))
        : (!activeView || (activeEditorView ? activeEditorView === activeView : (!windows.main || activeView === windows.main)))
      const element = windows.activeElement()
      if (isElement(element) && element.closest('.menu-layer, .title-bar-menus')) element.blur()
      if (!anyModal && sqlWorkspaceActive && sameWindow && documents.getSnapshot().documents.length) documents.focusActive()
    }
  }
}

/** A DOM node of any of the workbench's windows: a popout's nodes are not the main window's `Node`s. */
export function isNode(value: unknown): value is Node {
  if (typeof Node !== 'undefined' && value instanceof Node) return true
  return !!value && typeof value === 'object' && typeof (value as Node).nodeType === 'number' && typeof (value as Node).contains === 'function'
}

/** The SSIS document `trigger` is in, for `data-ssis-doc-owner` on what it opens in the page's body: the keyboard there is that document's. */
export function ssisDocumentOf(trigger: Element | null): string | undefined {
  return trigger?.closest('[data-ssis-doc-panel]')?.getAttribute('data-ssis-doc-panel') ?? undefined
}

/** An HTML element of any of the workbench's windows: a popout's elements are not the main window's `HTMLElement`s. */
export function isElement(value: unknown): value is HTMLElement {
  if (typeof HTMLElement !== 'undefined' && value instanceof HTMLElement) return true
  return !!value && typeof value === 'object' && (value as Node).nodeType === 1 && typeof (value as HTMLElement).focus === 'function' && typeof (value as HTMLElement).closest === 'function'
}

/** Whether the focus is nowhere for `area`: on nothing, on the page, or on a wrapper around `area`, such as the one Dockview
 *  puts around a panel, which has the focus after a press on a divider in it. */
export const focusNowhere = (active: Element | null | undefined, area: Node): boolean => !active || active.contains(area)

/** What a dialog gives focus back to when it closes: the focused element of the window the user is in, a popout's when
 *  the dialog opened from one (whether it shows over the main window or in a dialog window of its own). */
export function focusToReturn(registry: Pick<typeof windows, 'activeElement'> = windows): HTMLElement | null {
  const active = registry.activeElement()
  return isElement(active) ? active : null
}
/** A query's own prompt layer (its cost, safety or Run Mode prompt), drawn in its `.query-split-host` (`QueryPrompts`). */
export const promptLayerOf = (host: Element | null | undefined): HTMLElement | null => host?.querySelector<HTMLElement>(':scope > .document-prompt-layer') ?? null

/** Puts focus in the query's prompt, bringing its window forward as a focus on its editor would: on the control the prompt
 *  marks `data-prompt-focus` (the Run Mode prompt's chosen mode, as its modal does), else on its Cancel, which a stray
 *  Enter cannot turn into Run. A dialog closing over the query may still hold the window inert (the modal guard lifts
 *  it as the dialog leaves): focus goes there once it is lifted. `raise` false: the window stays where it is (focus moves
 *  within it, for when the user comes back). False when no prompt is drawn in `host`. */
export function focusQueryPrompt(host: Element | null | undefined, { raise = true }: { readonly raise?: boolean } = {}): boolean {
  const layer = promptLayerOf(host)
  const cancel = layer?.querySelector<HTMLElement>('[data-prompt-focus]:not(:disabled)')
    ?? (layer ? [...layer.querySelectorAll<HTMLButtonElement>('.dialog-footer button[type="button"]')].at(-1) : undefined)
  if (!cancel?.isConnected) return false
  const apply = () => {
    if (!cancel.isConnected) return
    if (raise) focusWindowOf(cancel)
    // Its layer scrolls in a query shorter than the prompt: what it asks at its top stays in view, not Cancel at its foot.
    cancel.focus({ preventScroll: true })
  }
  if (cancel.closest('[inert]')) afterModalUninerts(cancel.ownerDocument, cancel, apply)
  else apply()
  return true
}

/** The query host whose editor and output wait behind its own prompt, if `element` is one of theirs. */
export const waitingQueryOf = (element: Element | null | undefined): HTMLElement | null => {
  const host = element?.closest('.query-split[inert]')?.parentElement
  return host && promptLayerOf(host) ? host : null
}

/** The host of query `tabId`, in whichever window draws it, while it waits behind its own prompt. */
export function waitingQuery(tabId: string, views: readonly Window[] = windows.all()): HTMLElement | null {
  for (const view of views) {
    const host = view.document.querySelector<HTMLElement>(`.query-split-host[data-query-document="${CSS.escape(tabId)}"]`)
    const split = host?.querySelector(':scope > .query-split')
    if (split && waitingQueryOf(split) === host) return host
  }
  return null
}

/** Whether query `tabId` waits at its own prompt, which then takes the focus where it is drawn: what would change its text
 *  or caret (a bookmark, a Query Bar action) does nothing, for the run it asks about sends the text it had. */
export function promptHoldsTab(prompts: { shownFor(tabId: string): unknown }, tabId: string): boolean {
  if (!prompts.shownFor(tabId)) return false
  const host = waitingQuery(tabId)
  if (host) focusQueryPrompt(host)
  return true
}

/** Focuses `element` where it is, or the prompt its query waits behind (`element` is in that query's inert editor or
 *  output). For a focus remembered from before, such as a workspace's when the user switches back to it. */
export function focusInPlace(element: HTMLElement, { raise = true }: { readonly raise?: boolean } = {}): void {
  if (!focusQueryPrompt(waitingQueryOf(element), { raise })) element.focus()
}

/** Focuses the first of `candidates` that takes the focus: one in a hidden tab, or that is gone, leaves it where it was. */
export function focusFirst(candidates: Iterable<HTMLElement | null | undefined>): boolean {
  for (const element of candidates) {
    if (!element?.isConnected || element.checkVisibility?.({ visibilityProperty: true }) === false) continue
    const page = element.ownerDocument, before = page.activeElement
    focusInPlace(element)
    const now = page.activeElement
    if (now && now !== page.body && (now === element || now !== before)) return true
  }
  return false
}

/** Whether a prompt drawn in `host` is seen now: the query is in view (not in a hidden tab, workspace or minimized window),
 *  in the window the user is in. */
export function promptOnScreen(host: Element | null | undefined): boolean {
  const doc = host?.ownerDocument
  if (!host?.isConnected || !doc?.hasFocus() || doc.visibilityState === 'hidden') return false
  return !host.closest('[inert], [aria-hidden="true"], [hidden]')
}

/** Gives focus back to `element` in whichever window holds it, bringing a popout forward again (unless `raise` is false:
 *  focus waits there for the user's return). A query's editor that waits behind its own prompt gives it to the prompt. */
export function returnFocusTo(element: HTMLElement | null | undefined, main: Window | undefined = typeof window === 'undefined' ? undefined : window, { raise = true }: { readonly raise?: boolean } = {}): void {
  if (!element?.isConnected) return
  const doc = element.ownerDocument, view = doc.defaultView
  if (view?.closed) return
  if (focusQueryPrompt(waitingQueryOf(element), { raise })) return
  const apply = () => {
    if (!element.isConnected || view?.closed) return
    if (raise && view && view !== main) view.focus()
    giveBack(element)
  }
  if (element.closest('[inert]')) afterModalUninerts(doc, element, apply)
  else apply()
}
let foregrounded: { readonly view: Window; readonly inputRevision: number; readonly focusRevision: number } | undefined
/** Brings the OS window holding `node` to the front when it is open and not already the focused active workbench window. */
export function focusWindowOf(node: Node | null | undefined, registry: Pick<typeof windows, 'active'> = windows): void {
  const doc = node?.nodeType === 9 ? (node as Document) : node?.ownerDocument
  const view = doc?.defaultView
  if (!view || view.closed) return
  if (registry.active() !== view || view.document?.hasFocus?.() === false) {
    if (registry === windows) foregrounded = { view, inputRevision: windows.inputRevision, focusRevision: windows.focusRevision }
    view.focus()
  } else if (registry === windows) {
    foregrounded = undefined
  }
}
/** The window most recently foregrounded by `focusWindowOf` before OS focus or user input catches up, if still open. */
export function pendingFocusedWindow(): Window | undefined {
  if (!foregrounded) return undefined
  if (foregrounded.inputRevision !== windows.inputRevision || foregrounded.focusRevision !== windows.focusRevision || foregrounded.view.closed) {
    foregrounded = undefined
    return undefined
  }
  return foregrounded.view
}
const focusable = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'
/**
 * `returnFocusTo` for a modeless dialog (Options and About in their own windows): another dialog may have opened over the
 * main window meanwhile, and focus behind its backdrop would type into the query beneath it. That dialog takes focus
 * instead. `closing` matches the closing dialog, still in the page while React removes it (a selector, not the element:
 * Options closed with its window mid-save remounts over the main window). With no element, `otherwise` runs.
 */
export function returnFocusBeside(element: HTMLElement | null | undefined, closing: string, otherwise: () => void, main: Window | undefined = typeof window === 'undefined' ? undefined : window): void {
  const own = element?.isConnected ? element.ownerDocument : undefined, top = mainDocument()
  // A dialog over the main window holds every popout too, so the main window's comes before the element's own window.
  const blocking = [top, ...own && own !== top ? [own] : []].flatMap(doc => Array.from(doc?.querySelectorAll?.('[aria-modal="true"]') ?? []).reverse())
    .find(modal => isElement(modal) && !modal.closest(closing) && !(element && modal.contains(element)))
  if (isElement(blocking)) {
    // The closing modal may still be mounted while React commits its unmount, leaving `blocking` inert until then.
    afterModalUninerts(blocking.ownerDocument, blocking, () => {
      if (!blocking.isConnected) return
      // Its window comes forward, the main window too: closing a dialog opened from a popout leaves the OS to pick a window.
      const view = blocking.ownerDocument.defaultView
      if (view?.closed) return
      if (view) view.focus()
      // Where the user was in it (a document keeps its focused element while another window has the keyboard), else its
      // first field rather than its heading's close button.
      const active = blocking.ownerDocument.activeElement
      const first = Array.from(blocking.querySelectorAll(focusable)).find(item => !item.closest('.connection-heading, .dialog-titlebar')) ?? blocking.querySelector(focusable)
      const target = isElement(active) && active !== blocking && blocking.contains(active) ? active : first
      ;(isElement(target) ? target : blocking).focus()
    })
    return
  }
  if (element?.isConnected && !element.ownerDocument.defaultView?.closed) returnFocusTo(element, main)
  else if (top?.querySelector('[aria-modal="true"]')) afterModalUninerts(top, null, otherwise)
  else otherwise()
}
/** What takes the keyboard in a document that is a list: the list, or the header's first button while there is none (no access, a failed read, nothing
 *  to list), or else any button. */
export const listFocus = (root: ParentNode | null | undefined): HTMLElement | null | undefined =>
  root?.querySelector<HTMLElement>('[role="grid"]') ?? root?.querySelector<HTMLElement>('.document-actions button:not(:disabled)') ?? root?.querySelector<HTMLElement>('button:not(:disabled)')
/** The first element matching `selector` in any of the workbench's windows: Object Explorer's tree may be in a popout. */
export function findInWindows(selector: string): HTMLElement | null {
  for (const target of windows.all()) {
    const found = (target === windows.main ? mainDocument() : target.document)?.querySelector(selector)
    if (isElement(found)) return found
  }
  return null
}
