import type { WorkspaceId } from '../../../shared/workspace'
import { onUnexpectedError } from './errors'
import type { Disposable } from './types'

export type PopoutWindowKind = 'panel' | 'editor'
export interface AddWindowOptions {
  readonly workspace?: WorkspaceId
  readonly popoutKind?: PopoutWindowKind
}

/**
 * The workbench's windows: the main window and the popout windows its panels moved into (docs/popout-windows.md). Every
 * popout is the page's own same-origin child, so its content is this page's DOM and code; what differs per window is the
 * document focus is in, the workspace scope it belongs to, and the observers and frames that only that window's rendering drives.
 */
export class WindowRegistry {
  private readonly windows = new Set<Window>()
  private readonly workspaces = new WeakMap<Window, WorkspaceId>()
  private readonly popoutKinds = new Map<Window, PopoutWindowKind>()
  private mainWorkspace?: () => WorkspaceId
  private last: Window | undefined
  private inputVersion = 0
  private focusVersion = 0
  private focusOrder = 0
  private readonly focusedAt = new WeakMap<Window, number>()
  private readonly adoptions = new Set<() => void>()
  private readonly windowListeners = new Set<() => void>()
  private readonly activeListeners = new Set<() => void>()
  private readonly focusListeners = new Set<() => void>()
  private readonly inputListeners = new Set<(target: Window, event?: Event) => void>()
  private notifiedActive: Window | undefined
  constructor(readonly main: Window | undefined) {
    if (main) this.add(main)
    this.notifiedActive = this.active()
  }
  private notifyActive(): void {
    const current = this.active()
    if (current === this.notifiedActive) return
    this.notifiedActive = current
    for (const listener of [...this.activeListeners]) listener()
  }
  /** Binds the main window's active workspace reader; disposed when the workbench tears down. */
  setMainWorkspace(reader: () => WorkspaceId): Disposable {
    this.mainWorkspace = reader
    return { dispose: () => { if (this.mainWorkspace === reader) this.mainWorkspace = undefined } }
  }
  /** Whether a main-window workspace reader has been bound (`setMainWorkspace`). */
  hasMainWorkspace(): boolean { return this.mainWorkspace !== undefined }
  /** The workspace scope of `target`: the main window follows the active workspace; child windows remember their assigned scope (default `'sql'`). */
  workspaceOf(target: Window | null | undefined): WorkspaceId {
    if (!target || target === this.main) return this.mainWorkspace?.() ?? 'sql'
    return this.workspaces.get(target) ?? 'sql'
  }
  /** The workspace scope of the currently active window. */
  activeWorkspace(): WorkspaceId { return this.workspaceOf(this.active()) }
  /** Global count of open popout windows of `kind` across all workspaces. */
  popoutCount(kind: PopoutWindowKind): number {
    let count = 0
    for (const [target, registeredKind] of this.popoutKinds) {
      if (registeredKind === kind && !target.closed) count++
    }
    return count
  }
  /** Tracks the user's input in `target` (and optional workspace scope / popout kind); the returned disposable forgets it. */
  add(target: Window, scopeOrOptions?: WorkspaceId | AddWindowOptions): Disposable {
    const options = typeof scopeOrOptions === 'string' ? { workspace: scopeOrOptions } : scopeOrOptions
    this.windows.add(target)
    if (target !== this.main) this.workspaces.set(target, options?.workspace ?? 'sql')
    if (options?.popoutKind) this.popoutKinds.set(target, options.popoutKind)
    // The user's input, not focus: code focusing an element (a dialog opening in the main window) is not the user moving
    // there, and the windows' own focus is read from document.hasFocus().
    const used = (event?: Event) => {
      this.last = target
      this.focusedAt.set(target, ++this.focusOrder)
      this.inputVersion++
      this.notifyActive()
      for (const listener of [...this.inputListeners]) {
        if (!this.inputListeners.has(listener)) continue
        try { listener(target, event) } catch (error) { onUnexpectedError(error) }
      }
    }
    const focused = () => {
      this.focusedAt.set(target, ++this.focusOrder)
      this.focusVersion++
      this.notifyActive()
      for (const listener of [...this.focusListeners]) listener()
    }
    const events = ['pointerdown', 'keydown'] as const
    for (const event of events) target.addEventListener(event, used, true)
    target.addEventListener('focus', focused)
    for (const listener of [...this.windowListeners]) listener()
    this.notifyActive()
    return { dispose: () => {
      for (const event of events) target.removeEventListener(event, used, true)
      target.removeEventListener('focus', focused)
      if (!this.windows.delete(target)) return
      this.workspaces.delete(target)
      this.popoutKinds.delete(target)
      this.focusedAt.delete(target)
      if (this.last === target) this.last = undefined
      for (const listener of [...this.windowListeners]) listener()
      this.notifyActive()
    } }
  }
  /** Registration changes include background windows that never receive focus. */
  onDidChangeWindows(listener: () => void): Disposable {
    this.windowListeners.add(listener)
    return { dispose: () => { this.windowListeners.delete(listener) } }
  }
  /** Fires when the active workbench window changes (between the main window and a popout). */
  onDidChangeActive(listener: () => void): Disposable {
    this.activeListeners.add(listener)
    return { dispose: () => { this.activeListeners.delete(listener) } }
  }
  /** Fires when any registered window gets the focus, also when the user comes back to it from another application. */
  onDidFocus(listener: () => void): Disposable {
    this.focusListeners.add(listener)
    return { dispose: () => { this.focusListeners.delete(listener) } }
  }
  /** Fires on capture-phase user input (`pointerdown` or `keydown`) in a tracked window, before keybindings and menus. */
  onDidInput(listener: (target: Window, event?: Event) => void): Disposable {
    this.inputListeners.add(listener)
    return { dispose: () => { this.inputListeners.delete(listener) } }
  }
  /** Changes only for user input, so deferred focus can yield to a newer interaction in any workbench window. */
  get inputRevision(): number { return this.inputVersion }
  /** Changes on every OS window focus transition across registered windows. */
  get focusRevision(): number { return this.focusVersion }
  /**
   * The window the user is working in: of the windows with focus, the one focused or used most recently (a test driver
   * can give every window focus at once), else any focused popout; with none focused (a native dialog, another
   * application), the window used last; else the main window.
   */
  active(): Window | undefined {
    const last = this.last && this.windows.has(this.last) && !this.last.closed ? this.last : undefined
    const focused = this.all().filter(target => {
      const doc = target === this.main ? mainDocument() : target.document
      return typeof doc?.hasFocus === 'function' && doc.hasFocus()
    })
    if (focused.length > 0) {
      let best: Window | undefined
      let bestSeq = 0
      for (const target of focused) {
        const seq = this.focusedAt.get(target) ?? 0
        if (seq > bestSeq) { bestSeq = seq; best = target }
      }
      if (best) return best
      if (last && focused.includes(last)) return last
      return focused.find(target => target !== this.main) ?? this.main
    }
    return last ?? this.main
  }
  /** The active window's document; the main window's is this page's own `document`, since the page's code runs there. */
  activeDocument(): Document | undefined {
    const target = this.active()
    return target && target !== this.main ? target.document : mainDocument()
  }
  /** Monaco can retain text or widget focus in several documents. Limit its command lookup to the input window,
   *  keeping each window’s local focus and selection intact for native menus and later reactivation. */
  editorsForInput<T extends { getContainerDomNode?(): { readonly ownerDocument: Document } }>(editors: readonly T[]): readonly T[] {
    const page = this.activeDocument()
    return page ? editors.filter(editor => !editor.getContainerDomNode || editor.getContainerDomNode().ownerDocument === page) : editors
  }
  /** The focused element of the window the user is in (`document.activeElement` there). */
  activeElement(): Element | null { return this.activeDocument()?.activeElement ?? null }
  /** Whether `target` is one of the workbench's windows, still open. */
  has(target: Window | null | undefined): boolean { return !!target && this.windows.has(target) && !target.closed }
  all(): Window[] { return [...this.windows].filter(target => !target.closed) }
  /** Content moved between windows: observers bound to the old window's rendering bind to the new one. */
  adopted(): void { for (const listener of [...this.adoptions]) listener() }
  onDidAdopt(listener: () => void): Disposable {
    this.adoptions.add(listener)
    return { dispose: () => { this.adoptions.delete(listener) } }
  }
}

export const windows = new WindowRegistry(typeof window === 'undefined' ? undefined : window)

/** The window `node` is in now (it moves when its panel pops out or docks back). */
export function windowOf(node: Node): Window & typeof globalThis {
  return (node.ownerDocument?.defaultView ?? window) as Window & typeof globalThis
}

/**
 * A ResizeObserver from the window `element` is in. A window's observers see only what its own rendering lays out, so
 * one made by the main window never fires for an element in a popout; this one is made again in the element's window
 * whenever content moves between windows, and reports once after each move. Several elements share one observer; they
 * are in one window (the first's).
 */
export function observeResize(elements: Element | readonly Element[], callback: () => void): Disposable {
  const watched = Array.isArray(elements) ? elements as readonly Element[] : [elements as Element], element = watched[0]
  let owner: Window | undefined, observer: ResizeObserver | undefined
  const bind = () => {
    if (!element) return
    const target = windowOf(element)
    if (target === owner && observer) return
    observer?.disconnect()
    owner = target
    if (typeof target.ResizeObserver !== 'function') return
    observer = new target.ResizeObserver(() => callback())
    for (const one of watched) observer.observe(one)
  }
  bind()
  const adoption = windows.onDidAdopt(() => { const moved = owner !== undefined && !!element && owner !== windowOf(element); bind(); if (moved) callback() })
  return { dispose: () => { adoption.dispose(); observer?.disconnect(); observer = undefined } }
}

/** The same for an IntersectionObserver with the window's viewport as its root. */
export function observeIntersection(element: Element, callback: (entries: IntersectionObserverEntry[]) => void): Disposable {
  let owner: Window | undefined, observer: IntersectionObserver | undefined
  const bind = () => {
    const target = windowOf(element)
    if (target === owner && observer) return
    observer?.disconnect()
    owner = target
    if (typeof target.IntersectionObserver !== 'function') return
    observer = new target.IntersectionObserver(entries => callback(entries))
    observer.observe(element)
  }
  bind()
  const adoption = windows.onDidAdopt(bind)
  return { dispose: () => { adoption.dispose(); observer?.disconnect(); observer = undefined } }
}

/** The main window's document: this page's own, wherever its content is shown. */
export function mainDocument(): Document | undefined { return typeof document === 'undefined' ? undefined : document }

/**
 * Runs `callback` once on the next frame of any of the workbench's windows. Content in a popout runs on this page's code,
 * but a minimized or covered main window may draw no frames even with background throttling off; asking every open
 * window lets whichever draws first run it, so a popped-out grid or tree keeps updating.
 */
export function requestFrame(callback: () => void, registry: WindowRegistry = windows): () => void {
  const targets = registry.all()
  let done = false
  if (!targets.length) {
    if (typeof requestAnimationFrame === 'function') {
      const handle = requestAnimationFrame(() => { if (!done) { done = true; callback() } })
      return () => { if (!done) { done = true; if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle) } }
    }
    queueMicrotask(() => { if (!done) { done = true; callback() } })
    return () => { done = true }
  }
  const handles: [Window, number][] = []
  const cancel = () => {
    if (done) return
    done = true
    for (const [target, handle] of handles) if (!target.closed) target.cancelAnimationFrame(handle)
  }
  const run = () => {
    if (done) return
    cancel()
    callback()
  }
  for (const target of targets) {
    if (done) break
    handles.push([target, target.requestAnimationFrame(run)])
  }
  return cancel
}

export interface WatchModalsOptions {
  /** Containers whose direct children are watched (`subtree: false`) for modal backdrops/dialogs. */
  readonly directRoots?: readonly Element[]
  /** Optional containers with deeply nested modals watched with `subtree: true`. */
  readonly subtreeRoots?: readonly Element[]
}

export interface ModalMutationObserver extends Disposable {
  /** Updates observed roots; returns true if the observed root set changed. */
  setRoots(options?: WatchModalsOptions): boolean
}

const nonModalSubtrees = '.monaco-editor, .rg-frame, .results-grid, .explorer-tree, .search-results, .toast-layer, .menu-layer'

function nodeHasModal(node: Node, selector: string): boolean {
  if (node.nodeType !== 1) return false
  const element = node as Partial<Element>
  if (typeof element.matches !== 'function') return true
  if (element.matches(selector)) return true
  return (element.childElementCount ?? 1) > 0 && typeof element.querySelector === 'function' && !!element.querySelector(selector)
}

function sameElements(a: readonly Element[] | undefined, b: readonly Element[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * Observes `doc` for modal additions, removals, or `aria-modal` flips while skipping high-churn non-modal subtrees.
 * When `options.directRoots`/`options.subtreeRoots` are given, watches direct modal containers with `subtree: false`
 * so grid scroll, tree updates, and editor churn trigger zero observer callbacks.
 */
export function observeModalMutations(
  doc: Document,
  onChange: () => void,
  options?: WatchModalsOptions,
  includeNonModalSiblings?: () => boolean
): ModalMutationObserver {
  const view = doc.defaultView
  if (!view || typeof view.MutationObserver !== 'function') {
    return { setRoots: () => false, dispose: () => {} }
  }
  const selector = '[aria-modal="true"]'
  const relevant = (record: MutationRecord) => record.type === 'attributes' || (
    !(record.target as Partial<Element>).closest?.(nonModalSubtrees) &&
    [...record.addedNodes, ...record.removedNodes].some(node =>
      (includeNonModalSiblings?.() && node.nodeType === 1) || nodeHasModal(node, selector)))
  const observer = new view.MutationObserver(records => {
    if (records.some(relevant)) onChange()
  })
  let currentDirect: readonly Element[] | undefined
  let currentSubtree: readonly Element[] | undefined
  let usingFallback = false
  const attach = (next?: WatchModalsOptions): boolean => {
    const direct = next?.directRoots
    const subtree = next?.subtreeRoots
    const fallback = !direct && !subtree
    if (fallback && usingFallback) return false
    if (!fallback && !usingFallback && sameElements(currentDirect, direct) && sameElements(currentSubtree, subtree)) return false
    observer.disconnect()
    usingFallback = fallback
    currentDirect = direct ? [...direct] : undefined
    currentSubtree = subtree ? [...subtree] : undefined
    if (fallback) {
      if (doc.body) observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal'] })
      return true
    }
    const seen = new Set<Element>()
    for (const root of currentDirect ?? []) {
      if (!root || seen.has(root)) continue
      seen.add(root)
      observer.observe(root, { childList: true, attributes: true, attributeFilter: ['aria-modal'] })
    }
    for (const root of currentSubtree ?? []) {
      if (!root || seen.has(root)) continue
      seen.add(root)
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal'] })
    }
    return true
  }
  attach(options)
  return {
    setRoots: next => attach(next),
    dispose: () => observer.disconnect()
  }
}

const isHiddenWorkspaceModal = (element: Element | null | undefined): boolean =>
  typeof element?.closest === 'function' && !!element.closest('[data-workspace-hidden="true"]')

/** All visible `[aria-modal="true"]` elements in `doc`, skipping modals inside hidden workspace layers (`[data-workspace-hidden="true"]`). */
export function visibleModalsIn(doc: Document | null | undefined): Element[] {
  if (!doc) return []
  if (typeof doc.querySelectorAll === 'function') {
    return [...doc.querySelectorAll('[aria-modal="true"]')].filter(element => !isHiddenWorkspaceModal(element))
  }
  const single = typeof doc.querySelector === 'function' ? doc.querySelector('[aria-modal="true"]') : null
  return single && !isHiddenWorkspaceModal(single) ? [single] : []
}

/** Calls `opened` when a modal dialog appears in `doc` (one visible `[aria-modal="true"]` where there was none). */
export function watchModals(doc: Document, opened: () => void, options?: WatchModalsOptions): Disposable {
  let open = visibleModalsIn(doc).length > 0
  return observeModalMutations(doc, () => {
    const now = visibleModalsIn(doc).length > 0
    if (now && !open) opened()
    open = now
  }, options)
}

/** Whether the other workspace covers this one, which stays mounted under it. */
export const coveredLayer = (layer: Element | null | undefined): boolean => layer?.getAttribute('data-workspace-hidden') === 'true'

/**
 * Calls `covered` when the other workspace covers the one `element` is in. What a control opened in the page's body (a menu,
 * a popover) lies outside its workspace and would stay over the other one. In a popout window no workspace ever covers it.
 */
export function watchCovered(element: Element | null | undefined, covered: () => void): Disposable {
  const layer = element?.closest('.workspace-layer')
  if (!layer || typeof MutationObserver !== 'function') return { dispose: () => {} }
  const observer = new MutationObserver(() => { if (coveredLayer(layer)) covered() })
  observer.observe(layer, { attributes: true, attributeFilter: ['data-workspace-hidden'] })
  return { dispose: () => observer.disconnect() }
}
