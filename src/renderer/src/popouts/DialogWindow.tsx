import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { dialogCoordinate, dialogLimits, dialogOverlap, dialogWindowKinds, minimumCssLength, type DialogWindowKind } from '../../../shared/popouts'
import type { Platform } from '../../../shared/commands/keybindings'
import type { IconId } from '../../../shared/icons'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { KeptLength, KeptSize } from './kept-length'
import { pageZoomFactor, preparePopoutDocument } from './popout-document'
import { windows } from '../core/windows'

/**
 * Dialogs in OS windows of their own (docs/popout-windows.md, "Dialog windows"). Each is the page's same-origin
 * `about:blank` child, as a popout is: main allows only the names `varia-dialog-<kind>-<uuid>`, opens it frameless (macOS:
 * its traffic lights) for the page to draw the title bar, and keeps it above the main window. The dialog's React tree renders into it through a portal,
 * so it keeps the page's services and has no IPC of its own. Where the window cannot open (main refused it, or the page
 * runs without windows, as in unit tests) the dialog shows over the main window as before.
 */
export interface DialogWindowState {
  readonly inWindow: boolean
  readonly platform: Platform
  readonly ownerDocument: Document
  readonly maximizable: boolean
  readonly maximized: boolean
  readonly toggleMaximize: () => void
}
/**
 * ⌘W in a dialog window on macOS, which closes a window there: Electron's menu has no Close role for it, so the dialog's
 * own key handler takes it as its Cancel (the workbench's keys stay in its dispatcher, tests/keyboard-lint.test.ts), unless
 * something took it first: a shortcut being recorded.
 */
export const closesDialogWindow = (event: { readonly defaultPrevented: boolean; readonly key: string; readonly metaKey: boolean; readonly ctrlKey: boolean; readonly altKey: boolean; readonly shiftKey: boolean; readonly currentTarget: { readonly ownerDocument: Document } }, platform: Platform): boolean => {
  if (event.key.toLowerCase() !== 'w') return false
  return platform === 'darwin' && !event.defaultPrevented && event.currentTarget.ownerDocument !== document && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
}
const defaultDocument = (): Document => typeof document !== 'undefined' ? document : ({} as Document)
const noop = () => {}
const DialogWindowContext = createContext<DialogWindowState>({ inWindow: false, platform: 'win32', ownerDocument: defaultDocument(), maximizable: false, maximized: false, toggleMaximize: noop })
export const useDialogWindow = (): DialogWindowState => useContext(DialogWindowContext)

export interface Size { readonly width: number; readonly height: number }
export interface WindowBounds extends Size { readonly x: number; readonly y: number; readonly positioned: boolean }
const maxCoord = 1_000_000
const storageKey = (kind: DialogWindowKind) => 'varia.dialogWindow.' + kind
const storage = (): Storage | undefined => { try { return globalThis.localStorage } catch { return undefined } }
const safeCoord = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= -maxCoord && value <= maxCoord
const safeDim = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= dialogLimits.maxSize
const safeScale = (value: number): number => Number.isFinite(value) && value > 0 ? value : 1
const fitSize = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)))

/** A place in screen DIPs: a window's, or a display's work area. */
interface Area extends Size { readonly x: number; readonly y: number }
/** What is remembered of a resizable dialog window: its CSS-pixel size and, once it has one, its screen-DIP place. */
interface StoredBounds extends Size {
  readonly place?: { readonly x: number; readonly y: number }
  /** The zoom the user left it at, which gives the length on the screen its place was for. */
  readonly zoom: number
  /** The work area of the display it was on, which need not be the one the dialog is opened from. */
  readonly area?: Area
}
function storedBounds(kind: DialogWindowKind, stored: string | null | undefined): StoredBounds | undefined {
  if (!dialogWindowKinds[kind].resizable || !stored) return undefined
  try {
    const { x, y, width, height, zoom, area } = JSON.parse(stored) as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; zoom?: unknown; area?: Partial<Record<keyof Area, unknown>> | null }
    if (!safeDim(width) || !safeDim(height)) return undefined
    return {
      width, height,
      ...safeCoord(x) && safeCoord(y) ? { place: { x, y } } : {},
      zoom: typeof zoom === 'number' ? safeScale(zoom) : 1,
      ...area && safeCoord(area.x) && safeCoord(area.y) && safeDim(area.width) && safeDim(area.height) ? { area: { x: area.x, y: area.y, width: area.width, height: area.height } } : {}
    }
  } catch { return undefined /* A damaged cache entry is ignored. */ }
}

/** The size a dialog window should have: the one the user last left it (resizable kinds only), else its kind's default. */
function wantedSize(kind: DialogWindowKind, stored: string | null | undefined): Size {
  const { width, height } = storedBounds(kind, stored) ?? dialogWindowKinds[kind]
  return { width, height }
}

/** The size on the screen main gives a dialog window of `size` CSS pixels at `zoom`. */
const dipSize = (kind: DialogWindowKind, size: Size, zoom: number): Size =>
  ({ width: Math.max(dialogWindowKinds[kind].minWidth, Math.round(size.width * zoom)), height: Math.max(dialogWindowKinds[kind].minHeight, Math.round(size.height * zoom)) })
/** Keep a saved position on its display, moving only as far as needed to expose all four edges. */
function remembered(kind: DialogWindowKind, value: StoredBounds, place: { readonly x: number; readonly y: number }, size: Size, zoom: number, current: Area): { x: number; y: number } {
  const was = { ...place, ...dipSize(kind, value, value.zoom) }, now = dipSize(kind, size, zoom)
  // Keep other displays' saved positions. Main checks them against the current monitor layout.
  const here = dialogOverlap(was, current), saved = value.area
  const sameDisplay = saved && saved.x === current.x && saved.y === current.y
  // Legacy entries have no work area. Let main locate them if most of the window is on another display.
  const there = saved ? dialogOverlap(was, saved) : was.width * was.height / 2
  const area = sameDisplay || here > 0 && here >= there ? current : saved
  if (!area) return place
  return { x: dialogCoordinate(place.x, now.width, area.x, area.width), y: dialogCoordinate(place.y, now.height, area.y, area.height) }
}

/**
 * The size a dialog window opens at (in CSS pixels, scaled by main into screen DIPs): the size the user last left it
 * (resizable kinds only), else its kind's default, within its minimum and the screen. If the remembered size would
 * exceed the current screen work area (in screen DIPs, adjusted for `zoom`, e.g. saved on a large external display and
 * reopened on a smaller laptop or at higher zoom), it resets safely to the default instead of stretching full width.
 */
export function dialogWindowSize(kind: DialogWindowKind, screen: Size, stored: string | null | undefined = storage()?.getItem(storageKey(kind)), zoom = 1): Size {
  const limits = dialogWindowKinds[kind], scale = safeScale(zoom)
  // The minimum is in screen DIPs, as the OS window enforces it: zoomed in, fewer CSS pixels fill it.
  const minWidth = minimumCssLength(limits.minWidth, scale), minHeight = minimumCssLength(limits.minHeight, scale)
  const maxWidth = Math.max(minWidth, Math.floor((screen.width - 32) / scale))
  const maxHeight = Math.max(minHeight, Math.floor((screen.height - 32) / scale))
  const wanted = wantedSize(kind, stored), { width, height } = wanted.width <= maxWidth && wanted.height <= maxHeight ? wanted : limits
  return { width: fitSize(width, minWidth, maxWidth), height: fitSize(height, minHeight, maxHeight) }
}

/**
 * Centred over the anchor window (active popout or main window): `x` and `y` are in screen DIPs (matching `screenX` /
 * `outerWidth` and `scaleBounds`, clamped to the anchor's work area), while `width` and `height` remain in CSS pixels
 * (scaled by `zoom` in main, at least
 * `minDip` when zoomed out).
 */
export interface AnchorWindow {
  readonly screenX: number
  readonly screenY: number
  readonly outerWidth: number
  readonly outerHeight: number
  readonly screen?: { readonly availWidth?: number; readonly availHeight?: number; readonly availLeft?: number; readonly availTop?: number }
}

export function centredBounds(anchor: AnchorWindow, size: Size, zoom = 1, minDip?: Size, screen?: Size): Size & { x: number; y: number } {
  const scale = safeScale(zoom)
  const dipWidth = Math.max(minDip?.width ?? 0, Math.round(size.width * scale))
  const dipHeight = Math.max(minDip?.height ?? 0, Math.round(size.height * scale))
  const x = Math.round(anchor.screenX + (anchor.outerWidth - dipWidth) / 2)
  const y = Math.round(anchor.screenY + Math.max(0, (anchor.outerHeight - dipHeight) / 2))
  const { availLeft, availTop, availWidth, availHeight } = anchor.screen ?? {}
  const width = screen?.width ?? availWidth, height = screen?.height ?? availHeight
  return {
    x: safeCoord(availLeft) ? dialogCoordinate(x, dipWidth, availLeft, width || Infinity) : x,
    y: safeCoord(availTop) ? dialogCoordinate(y, dipHeight, availTop, height || Infinity) : y,
    ...size
  }
}

/**
 * Full window bounds for a dialog window: restores the user's saved position and size when both remain valid and fit
 * within the current screen, moved in where the dialog would reach past a work area edge (`remembered`);
 * otherwise falls back to centred (and default size if the saved size was too large).
 */
export function dialogWindowBounds(
  kind: DialogWindowKind,
  main: AnchorWindow,
  screen: Size,
  stored: string | null | undefined = storage()?.getItem(storageKey(kind)),
  zoom = 1
): WindowBounds {
  const limits = dialogWindowKinds[kind], size = dialogWindowSize(kind, screen, stored, zoom), value = storedBounds(kind, stored)
  if (value?.place) {
    // A size raised to the minimum because it was saved further zoomed in keeps its place too; any other changed size is centred.
    const raised = value.width <= size.width && value.height <= size.height
      && value.width >= minimumCssLength(limits.minWidth, value.zoom) && value.height >= minimumCssLength(limits.minHeight, value.zoom)
    if ((value.width === size.width && value.height === size.height) || raised) {
      const current: Area = { x: main.screen?.availLeft ?? 0, y: main.screen?.availTop ?? 0, ...screen }
      return { ...remembered(kind, value, value.place, size, safeScale(zoom), current), ...size, positioned: true }
    }
  }
  return { ...centredBounds(main, size, zoom, { width: limits.minWidth, height: limits.minHeight }, screen), positioned: false }
}

interface SavedBounds extends Size { readonly x?: number; readonly y?: number; readonly zoom?: number; readonly area?: Area }
/** Remembers a resizable dialog window's CSS-pixel size and, when finite integers are provided, its screen-DIP coordinates
 *  with the zoom (left out at 100 %) and the work area they were for. */
export function rememberDialogWindowBounds(kind: DialogWindowKind, bounds: SavedBounds): void {
  if (!dialogWindowKinds[kind].resizable || !(bounds.width >= 1) || !(bounds.height >= 1)) return
  const payload: { -readonly [key in keyof SavedBounds]: SavedBounds[key] } = { width: Math.round(bounds.width), height: Math.round(bounds.height) }
  if (typeof bounds.x === 'number' && Number.isFinite(bounds.x) && typeof bounds.y === 'number' && Number.isFinite(bounds.y)) {
    const x = Math.round(bounds.x), y = Math.round(bounds.y)
    if (safeCoord(x) && safeCoord(y)) {
      Object.assign(payload, { x, y })
      if (bounds.zoom !== undefined && bounds.zoom !== 1) payload.zoom = bounds.zoom
      if (bounds.area) payload.area = bounds.area
    }
  }
  try { storage()?.setItem(storageKey(kind), JSON.stringify(payload)) } catch { /* Storage blocked or full. */ }
}

/** Remembers a resizable dialog window's size for the next time it opens. */
export function rememberDialogWindowSize(kind: DialogWindowKind, size: Size): void {
  rememberDialogWindowBounds(kind, size)
}

/** What to remember of an open dialog window: its CSS-pixel size and screen-DIP place, until the user changes them. */
interface OpenedBounds {
  readonly size: Size
  readonly kept: KeptSize
  readonly x: KeptLength
  readonly y: KeptLength
  readonly at: Area
  /** The zoom to save with bounds the user leaves alone: the one they were left at, when they were remembered. */
  readonly zoom: number
  /** It did not open as the user left it (or at the default size), which did not fit or was off every screen: leaving it
   *  alone keeps those bounds. */
  readonly refitted: boolean
}
interface Host { readonly child: Window; readonly name: string; readonly bounds: OpenedBounds; dispose(): void }
function openWindowWithBounds(kind: DialogWindowKind, bounds: Size & { x: number; y: number }): { readonly child: Window; readonly name: string } | null {
  const name = `varia-dialog-${kind}-${crypto.randomUUID()}`
  try {
    const child = window.open('about:blank', name, `left=${bounds.x},top=${bounds.y},width=${bounds.width},height=${bounds.height}`)
    return child ? { child, name } : null
  } catch {
    return null
  }
}

function openHost(
  kind: DialogWindowKind,
  attach: (target: Window) => { dispose(): void },
  title?: string,
  anchor?: Window,
  container?: HTMLDivElement | null,
  rescueContainer?: (expectedDoc?: Document) => void
): Host | undefined {
  const hostAnchor = anchor && !anchor.closed ? anchor : (windows.active?.() ?? window)
  const screen = {
    width: hostAnchor.screen?.availWidth || window.screen.availWidth,
    height: hostAnchor.screen?.availHeight || window.screen.availHeight
  }
  const limits = dialogWindowKinds[kind], minDip: Size = { width: limits.minWidth, height: limits.minHeight }
  const zoom = pageZoomFactor()
  const stored = storage()?.getItem(storageKey(kind)) ?? null
  const first = dialogWindowBounds(kind, hostAnchor, screen, stored, zoom)
  const firstSize: Size = { width: first.width, height: first.height }
  let at: Size & { readonly x: number; readonly y: number } = first
  let opened = openWindowWithBounds(kind, first)
  if (!opened && first.positioned) {
    at = centredBounds(hostAnchor, firstSize, zoom, minDip, screen)
    opened = openWindowWithBounds(kind, at)
  }
  if (!opened) {
    const fallbackSize = dialogWindowSize(kind, screen, null, zoom)
    if (fallbackSize.width !== first.width || fallbackSize.height !== first.height) {
      at = centredBounds(hostAnchor, fallbackSize, zoom, minDip, screen)
      opened = openWindowWithBounds(kind, at)
    }
  }
  if (!opened) return undefined
  const { child, name } = opened
  let prepared: ReturnType<typeof preparePopoutDocument> | undefined, attached: { dispose(): void } | undefined
  try {
    prepared = preparePopoutDocument(child, document, title ?? dialogWindowKinds[kind].title)
    if (container) {
      container.className = 'dialog-window-root'
      delete container.dataset.maximized
      container.removeAttribute('role')
      prepared.root.replaceWith(container)
    } else {
      prepared.root.className = 'dialog-window-root'
    }
    child.document.body.className = 'popout-body dialog-window-body'
    // `workbench.attachWindow(child, workspace)` registers the child window with Monaco's multi-window registry
    // (`registerMonacoWindow`), keybindings, menus, focus tracking, and reduced-motion observers, and disposes them all on close.
    attached = attach(child)
  } catch {
    rescueContainer?.(child.document)
    prepared?.dispose(); attached?.dispose(); if (!child.closed) child.close()
    return undefined
  }
  const frame = prepared, listeners = attached, wanted = wantedSize(kind, stored)
  const left = first.positioned ? storedBounds(kind, stored) : undefined
  const width = Math.max(limits.minWidth, at.width * zoom), height = Math.max(limits.minHeight, at.height * zoom)
  // On Windows the reported size includes the invisible resize border (`winThickFrameInset`), and the place starts at it.
  const bounds: OpenedBounds = {
    size: { width: at.width, height: at.height },
    kept: new KeptSize(new KeptLength(at.width, width, 16, 24), new KeptLength(at.height, height, 16, 24), zoom),
    x: new KeptLength(at.x, at.x, 16, 16),
    y: new KeptLength(at.y, at.y, 16, 16),
    at: { x: at.x, y: at.y, width: Math.round(width), height: Math.round(height) },
    zoom: left?.zoom ?? zoom,
    refitted: (left?.place && (at.x !== left.place.x || at.y !== left.place.y)) || at.width !== wanted.width || at.height !== wanted.height
  }
  return { child, name, bounds, dispose: () => { listeners.dispose(); frame.dispose() } }
}

/**
 * Electron 41.3+ on Windows (electron#51679) outsets frameless resizable HWNDs by the invisible DWM thickFrame inset
 * TLBR(0, T, T, T) (~7–8 DIP at 100% DPI; >= 4 DIP even with PaddedBorderWidth = 0) while BrowserWindow.getBounds() and
 * setBounds() stay logical (inset-subtracted). Blink's screenX/outerWidth/outerHeight report the raw HWND rect, so
 * detect the 2T : T horizontal/vertical delta (ignoring <= 2 px zoom/DPI rounding noise and docked DevTools) and return T.
 */
function winThickFrameInset(outerW: number, outerH: number, dipW: number, dipH: number): number {
  const deltaW = outerW - dipW, deltaH = outerH - dipH
  if (deltaW < 6 || deltaH < 3) return 0
  const halfW = deltaW / 2
  if (halfW > 20 || deltaH > 20 || Math.abs(halfW - deltaH) > 3) return 0
  return Math.round((deltaW + deltaH) / 3)
}

function readChildBounds(
  child: Window,
  kind: DialogWindowKind,
  opened: OpenedBounds,
  platform: Platform,
  zoom = pageZoomFactor()
): SavedBounds | undefined {
  // A minimized window reports no size and a place off every screen.
  if (!(child.innerWidth > 0) || !(child.innerHeight > 0) || child.screenX <= -30_000 || child.screenY <= -30_000) return undefined
  const openedSize = opened.size, scale = safeScale(zoom), limits = dialogWindowKinds[kind]
  let x = typeof child.screenX === 'number' && Number.isFinite(child.screenX) ? Math.round(child.screenX) : undefined
  const y = typeof child.screenY === 'number' && Number.isFinite(child.screenY) ? Math.round(child.screenY) : undefined
  let width = child.innerWidth, height = child.innerHeight
  const outerW = typeof child.outerWidth === 'number' && Number.isFinite(child.outerWidth) && child.outerWidth > 0 ? child.outerWidth : undefined
  const outerH = typeof child.outerHeight === 'number' && Number.isFinite(child.outerHeight) && child.outerHeight > 0 ? child.outerHeight : undefined
  // Before main's commit-time zoom sync reaches the child, innerWidth/innerHeight reflect stale about:blank zoom on both
  // axes (at least one 9.5% zoom step away from outerWidth/outerHeight), whereas outerWidth/outerHeight are screen DIPs.
  const staleZoom = outerW !== undefined && outerH !== undefined && Math.abs(width * scale - outerW) > outerW * 0.05 && Math.abs(height * scale - outerH) > outerH * 0.05
  let winInset = 0
  if (platform === 'win32' && outerW !== undefined && outerH !== undefined) {
    if (!staleZoom) {
      winInset = winThickFrameInset(outerW, outerH, Math.round(width * scale), Math.round(height * scale))
    } else if (staleZoom) {
      const expectedDipW = Math.max(limits.minWidth, Math.round(openedSize.width * scale))
      const expectedDipH = Math.max(limits.minHeight, Math.round(openedSize.height * scale))
      winInset = winThickFrameInset(outerW, outerH, expectedDipW, expectedDipH)
    }
    if (winInset > 0 && x !== undefined) x += winInset
  }
  if (staleZoom) {
    width = Math.round((outerW - winInset * 2) / scale)
    height = Math.round((outerH - winInset) / scale)
  }
  const reportedWidth = outerW ?? width * scale, reportedHeight = outerH ?? height * scale
  // The OS holds the window to its minimum, so anything smaller is a window on its way out.
  if (reportedWidth < limits.minWidth - 16 || reportedHeight < limits.minHeight - 16) return undefined
  // The size it opened with stands until the user resizes the window: a zoom changes innerWidth/innerHeight and leaves the
  // window as it is, main raises a zoomed-out window to its minimum, and display scaling rounds it.
  const size = opened.kept.read({ width: reportedWidth, height: reportedHeight }, { width, height }, zoom)
  const place = x !== undefined && y !== undefined ? { x: opened.x.read(child.screenX, x), y: opened.y.read(child.screenY, y) } : undefined
  const untouched = size.width === openedSize.width && size.height === openedSize.height && place?.x === opened.at.x && place.y === opened.at.y
  const { availLeft, availTop, availWidth, availHeight } = (child.screen ?? {}) as Partial<Screen> & { availLeft?: number; availTop?: number }
  const area = safeCoord(availLeft) && safeCoord(availTop) && safeDim(availWidth) && safeDim(availHeight) ? { x: availLeft, y: availTop, width: availWidth, height: availHeight } : undefined
  // Main can refit a saved dialog on a different display whose usable area has changed since it was saved.
  // A disjoint display means the user moved the window there before the first save poll.
  const overlap = area ? dialogOverlap(opened.at, area) : 0
  const nativeFit = overlap > 0 && overlap < opened.at.width * opened.at.height
  const refitted = nativeFit || opened.refitted && size.width === openedSize.width && size.height === openedSize.height
  if (refitted && !opened.kept.changed && !opened.x.changed && !opened.y.changed) return undefined
  // `kept.zoom`, not the zoom now: the size kept is the window's length on the screen at that one.
  return { ...place, ...size, zoom: untouched ? opened.zoom : opened.kept.zoom, ...area ? { area } : {} }
}

function childLooksMaximized(child: Window, platform: Platform, zoom = pageZoomFactor()): boolean | undefined {
  const availW = child.screen?.availWidth, availH = child.screen?.availHeight
  const outerW = child.outerWidth, outerH = child.outerHeight
  if (!availW || !availH || !outerW || !outerH) return undefined
  let logicalW = outerW, logicalH = outerH
  if (platform === 'win32' && Number.isFinite(child.innerWidth) && Number.isFinite(child.innerHeight) && child.innerWidth > 0 && child.innerHeight > 0) {
    const scale = safeScale(zoom)
    const inset = winThickFrameInset(outerW, outerH, Math.round(child.innerWidth * scale), Math.round(child.innerHeight * scale))
    if (inset > 0) { logicalW -= inset * 2; logicalH -= inset }
  }
  return logicalW >= availW - 4 && logicalH >= availH - 4
}

/**
 * Shows `children` (a dialog's `role="dialog"` element) in a dialog window of `kind`, or over the main window where it
 * cannot open. `onClose` runs when the user closes the window itself (its close button, Alt+F4, ⌘W); `raise` brings an open
 * window forward whenever it changes (Tools › Options… again while it is open). `returnsFocus` is asked as the window goes:
 * false leaves the opener's window where it is, for a dialog that closes by itself while the user works elsewhere.
 */
export default function DialogWindow({
  kind,
  title,
  backdropClassName,
  onBackdropMouseDown,
  onClose,
  raise,
  returnsFocus,
  children
}: {
  readonly kind: DialogWindowKind
  readonly title?: string
  readonly backdropClassName?: string
  readonly onBackdropMouseDown?: () => void
  readonly onClose: () => void
  readonly raise?: unknown
  readonly returnsFocus?: () => boolean
  readonly children: ReactNode
}) {
  const workbench = useOptionalWorkbench()
  const platform: Platform = workbench?.platform ?? 'win32'
  const maximizable = dialogWindowKinds[kind].maximizable
  // undefined until the window is tried; null when the dialog shows over the main window.
  // When dialogWindows is disabled (e.g. unit tests without WorkbenchProvider), start in fallback mode immediately.
  const [host, setHost] = useState<Host | null | undefined>(() => workbench?.dialogWindows ? undefined : null)
  const hostRef = useRef<Host | null | undefined>(host)
  hostRef.current = host
  const [container] = useState<HTMLDivElement | null>(() => (
    typeof document !== 'undefined' && workbench?.dialogWindows ? document.createElement('div') : null
  ))
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const adoptedFromChildRef = useRef(false)
  const [maximized, setMaximized] = useState(false)
  const maximizedRef = useRef(false)
  const maximizedSizeRef = useRef<Size | undefined>(undefined)
  const togglingMaximizeRef = useRef(false)
  const maximizeSeqRef = useRef(0)
  const cancelSaveTimerRef = useRef<(() => void) | undefined>(undefined)
  const saveNowRef = useRef<(() => void) | undefined>(undefined)
  const closeRef = useRef(onClose)
  const fellBack = useRef(false)
  closeRef.current = onClose
  const backdropMouseDownRef = useRef(onBackdropMouseDown)
  backdropMouseDownRef.current = onBackdropMouseDown
  const returnsFocusRef = useRef(returnsFocus)
  returnsFocusRef.current = returnsFocus
  const titleRef = useRef(title)
  titleRef.current = title
  const backdropClasses = backdropClassName ? `modal-backdrop ${backdropClassName}` : 'modal-backdrop'
  const hasBackdropMouseDown = !!onBackdropMouseDown
  const fallbackAttrsRef = useRef({ backdropClasses, maximizable, maximized, hasBackdropMouseDown })
  fallbackAttrsRef.current = { backdropClasses, maximizable, maximized, hasBackdropMouseDown }

  const applyFallbackAttrs = useCallback((target: HTMLDivElement) => {
    const attrs = fallbackAttrsRef.current
    target.className = attrs.backdropClasses
    if (attrs.maximizable && attrs.maximized) target.dataset.maximized = 'true'
    else delete target.dataset.maximized
    if (attrs.hasBackdropMouseDown) target.setAttribute('role', 'presentation')
    else target.removeAttribute('role')
  }, [])

  const rescueContainer = useCallback((expectedDoc?: Document) => {
    if (!container || typeof document === 'undefined') return
    if (expectedDoc ? container.ownerDocument !== expectedDoc : container.ownerDocument === document) return
    adoptedFromChildRef.current = true
    // Let focus handlers finish in the child document before adoption changes the field's owner.
    const active = container.ownerDocument.activeElement
    if (active && container.contains(active) && 'blur' in active && typeof active.blur === 'function') active.blur()
    try { document.adoptNode(container) } catch { container.remove() }
  }, [container])

  const attachAnchor = useCallback((node: HTMLSpanElement | null) => {
    anchorRef.current = node
    if (!node || !container || hostRef.current !== null || !node.parentNode) return
    applyFallbackAttrs(container)
    if (container.parentNode !== node.parentNode || container.previousSibling !== node) node.after(container)
  }, [applyFallbackAttrs, container])

  useLayoutEffect(() => () => { container?.remove() }, [container])

  useLayoutEffect(() => {
    if (!container) return
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (hostRef.current === null && event.target === container) backdropMouseDownRef.current?.()
    }
    container.addEventListener('mousedown', onMouseDown)
    return () => container.removeEventListener('mousedown', onMouseDown)
  }, [container])

  useLayoutEffect(() => {
    if (!container || host === undefined) return
    if (host) {
      if (host.child.closed) return
      container.className = 'dialog-window-root'
      delete container.dataset.maximized
      container.removeAttribute('role')
      const before = container.ownerDocument
      if (container.parentNode !== host.child.document.body) host.child.document.body.prepend(container)
      if (container.ownerDocument !== before) windows.adopted()
      return
    }
    applyFallbackAttrs(container)
    const anchor = anchorRef.current
    if (!anchor?.parentNode) return
    const before = container.ownerDocument
    if (container.parentNode !== anchor.parentNode || container.previousSibling !== anchor) anchor.after(container)
    if (adoptedFromChildRef.current || container.ownerDocument !== before) {
      adoptedFromChildRef.current = false
      windows.adopted()
    }
  }, [applyFallbackAttrs, container, host, backdropClasses, maximizable, maximized, hasBackdropMouseDown])

  useLayoutEffect(() => {
    if (!workbench?.dialogWindows) {
      hostRef.current = null
      setHost(null)
      return
    }
    // A microtask later, so React's development double run (StrictMode) cancels the first before it opens a window.
    let cancelled = false, cleanup: (() => void) | undefined
    queueMicrotask(() => { if (!cancelled) cleanup = open() })
    return () => { cancelled = true; cleanup?.() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, workbench])

  function open(): (() => void) | undefined {
    // The window the user opened the dialog from: anchor bounds & workspace scope to it so Monitor 2 popouts stay on Monitor 2.
    const opener = windows.active?.() ?? window
    const openerWorkspace = windows.workspaceOf?.(opener) ?? 'sql'
    const beforeDoc = container?.ownerDocument
    const opened = workbench?.dialogWindows
      ? openHost(kind, target => workbench.attachWindow(target, openerWorkspace), titleRef.current, opener, container, rescueContainer)
      : undefined
    maximizeSeqRef.current++
    togglingMaximizeRef.current = false
    maximizedRef.current = false
    maximizedSizeRef.current = undefined
    setMaximized(false)
    if (opened && container && hostRef.current !== undefined && (adoptedFromChildRef.current || container.ownerDocument !== beforeDoc)) {
      adoptedFromChildRef.current = false
      windows.adopted()
    }
    hostRef.current = opened ?? null
    setHost(opened ?? null)
    if (!opened) return undefined
    const { child, bounds } = opened
    let closing = false, hostDisposed = false, timer: ReturnType<typeof setTimeout> | undefined
    let poll: ReturnType<typeof setInterval> | undefined
    let lastSnapshot = ''
    const cancelPendingSave = () => {
      clearTimeout(timer)
      timer = undefined
    }
    const disposeOpened = () => {
      if (hostDisposed) return
      hostDisposed = true
      opened.dispose()
    }
    const saveNow = () => {
      if (child.closed || maximizedRef.current || togglingMaximizeRef.current || childLooksMaximized(child, platform) === true) return
      const current = readChildBounds(child, kind, bounds, platform)
      if (!current) return
      const encoded = JSON.stringify(current)
      if (encoded === lastSnapshot) return
      lastSnapshot = encoded
      rememberDialogWindowBounds(kind, current)
    }
    cancelSaveTimerRef.current = cancelPendingSave
    saveNowRef.current = saveNow
    let childFocused = !child.closed && typeof child.document?.hasFocus === 'function' && child.document.hasFocus()
    let lastBlurAt = 0
    let closedByWindow = false
    let focusedBeforeClose = false
    const onChildFocus = () => { if (!closing) childFocused = true }
    const onChildBlur = () => {
      if (!closing) {
        if (childFocused) lastBlurAt = Date.now()
        childFocused = false
      }
      saveNow()
    }
    // Once, whichever notices first (pagehide or the poll): a dialog still open after it (saving or confirming unsaved
    // edits) moves over the main window without unmounting its React tree.
    const closed = () => {
      if (closing) return
      closedByWindow = true
      focusedBeforeClose = (!child.closed && typeof child.document?.hasFocus === 'function' && child.document.hasFocus())
        || childFocused
        || (lastBlurAt > 0 && Date.now() - lastBlurAt < 250)
      closing = true
      clearInterval(poll)
      cancelPendingSave()
      saveNow()
      rescueContainer(child.document)
      disposeOpened()
      fellBack.current = focusedBeforeClose
      closeRef.current()
      // A dialog that stays open (Options while OK saves or asking to discard unsaved edits) shows over the main window
      // from here; one that closed is gone in the same render.
      setHost(current => {
        if (current !== opened) return current
        hostRef.current = null
        return null
      })
    }
    // Keep maximized state synced with OS-driven maximize/restore (Windows Snap, Win+Up/Down, taskbar, titlebar drag)
    // while preserving Restore state when DPI/multi-monitor scaling reports outerWidth/outerHeight below availWidth/availHeight.
    const syncMaximized = () => {
      if (!maximizable || child.closed || togglingMaximizeRef.current) return
      const looks = childLooksMaximized(child, platform)
      const outerW = child.outerWidth, outerH = child.outerHeight
      if (!maximizedRef.current) {
        if (looks !== true) return
        maximizedRef.current = true
        maximizedSizeRef.current = outerW > 0 && outerH > 0 ? { width: outerW, height: outerH } : undefined
        setMaximized(true)
        return
      }
      if (looks === true) {
        if (outerW > 0 && outerH > 0) maximizedSizeRef.current = { width: outerW, height: outerH }
        return
      }
      if (looks !== false || !outerW || !outerH) return
      const maxSize = maximizedSizeRef.current
      // When maximized via IPC on a DPI-scaled display, the maximize resize can arrive after resolve with larger
      // dimensions than normal; record that maximized size and only clear maximized once the window actually shrinks.
      if (!maxSize || (outerW >= maxSize.width - 8 && outerH >= maxSize.height - 8)) {
        if (!maxSize || outerW > maxSize.width || outerH > maxSize.height) maximizedSizeRef.current = { width: outerW, height: outerH }
        return
      }
      maximizedRef.current = false
      maximizedSizeRef.current = undefined
      setMaximized(false)
    }
    const resized = () => {
      syncMaximized()
      if (maximizedRef.current || togglingMaximizeRef.current) {
        cancelPendingSave()
        return
      }
      cancelPendingSave()
      timer = setTimeout(saveNow, 300)
    }
    child.addEventListener('pagehide', closed)
    child.addEventListener('resize', resized)
    child.addEventListener('focus', onChildFocus)
    child.addEventListener('blur', onChildBlur)
    // A window torn down without its pagehide (by the OS, or a crash), which popouts watch for the same way, plus periodic position capture.
    poll = setInterval(() => {
      if (child.closed) closed()
      else { syncMaximized(); saveNow() }
    }, 1000)
    return () => {
      const hadFocus = closedByWindow
        ? focusedBeforeClose
        : (!child.closed && typeof child.document?.hasFocus === 'function' && child.document.hasFocus())
      closing = true
      maximizeSeqRef.current++
      clearInterval(poll)
      cancelPendingSave()
      saveNow()
      togglingMaximizeRef.current = false
      if (cancelSaveTimerRef.current === cancelPendingSave) cancelSaveTimerRef.current = undefined
      if (saveNowRef.current === saveNow) saveNowRef.current = undefined
      child.removeEventListener('pagehide', closed)
      child.removeEventListener('resize', resized)
      child.removeEventListener('focus', onChildFocus)
      child.removeEventListener('blur', onChildBlur)
      rescueContainer(child.document)
      disposeOpened()
      if (!child.closed) child.close()
      // The main window takes the keyboard back for the focus the dialog returns, when the dialog opened from it;
      // a parent dialog window (e.g. SsisEditorModal -> ExpressionEditorModal) regains focus directly.
      // Never steal OS focus when the closing dialog window was unfocused (e.g. user switched to another app/window).
      if (!hadFocus || returnsFocusRef.current?.() === false) return
      if (!opener || opener === window) window.focus()
      else if (!opener.closed && typeof opener.focus === 'function') opener.focus()
    }
  }
  useEffect(() => {
    if (host && !host.child.closed) host.child.document.title = title ?? dialogWindowKinds[kind].title
  }, [host, kind, title])

  useEffect(() => {
    if (host !== null || !fellBack.current) return
    fellBack.current = false
    window.focus()
    const active = document.activeElement
    if (container && (!active || (!container.contains(active) && !active.closest?.('[aria-modal="true"]')))) {
      container.querySelector<HTMLElement>('[aria-modal="true"], [role="dialog"]')?.focus({ preventScroll: true })
    }
  }, [container, host])
  useEffect(() => { if (raise !== undefined && host && !host.child.closed) host.child.focus() }, [raise, host])

  const toggleMaximize = useCallback(() => {
    if (!maximizable) return
    if (host && !host.child.closed) {
      cancelSaveTimerRef.current?.()
      const ipc = typeof window !== 'undefined' ? window.varia?.toggleDialogMaximize : undefined
      if (ipc) {
        if (!maximizedRef.current) saveNowRef.current?.()
        const targetHost = host
        const seq = ++maximizeSeqRef.current
        togglingMaximizeRef.current = true
        void ipc(targetHost.name).then(res => {
          if (hostRef.current !== targetHost || targetHost.child.closed || maximizeSeqRef.current !== seq) return
          togglingMaximizeRef.current = false
          if (res.ok) {
            maximizedRef.current = res.value.maximized
            maximizedSizeRef.current = res.value.maximized && targetHost.child.outerWidth > 0 && targetHost.child.outerHeight > 0
              ? { width: targetHost.child.outerWidth, height: targetHost.child.outerHeight }
              : undefined
            setMaximized(res.value.maximized)
          }
        }, () => {
          if (hostRef.current !== targetHost || maximizeSeqRef.current !== seq) return
          togglingMaximizeRef.current = false
        })
      } else {
        const next = !maximizedRef.current
        maximizedRef.current = next
        setMaximized(next)
      }
      return
    }
    const next = !maximizedRef.current
    maximizedRef.current = next
    setMaximized(next)
  }, [host, maximizable])

  if (host === undefined) return null
  const state: DialogWindowState = {
    inWindow: !!host,
    platform,
    ownerDocument: host ? host.child.document : defaultDocument(),
    maximizable,
    maximized,
    toggleMaximize
  }
  return <DialogWindowContext.Provider value={state}>
    {!host && container && <span ref={attachAnchor} hidden aria-hidden="true" />}
    {container ? createPortal(children, container) : <div
      className={backdropClasses}
      data-maximized={maximizable && maximized ? 'true' : undefined}
      role={onBackdropMouseDown ? 'presentation' : undefined}
      onMouseDown={onBackdropMouseDown ? event => { if (event.target === event.currentTarget) onBackdropMouseDown() } : undefined}
    >
      {children}
    </div>}
  </DialogWindowContext.Provider>
}

/**
 * A dialog's heading: in a dialog window, its title bar (dragged to move the window), with maximize/restore (when
 * maximizable) and close buttons or, on macOS, beside the traffic lights; over the main window, the heading with its
 * expand/restore (when maximizable) and close buttons.
 */
export function DialogHeading({
  id,
  title,
  closeLabel,
  disabled,
  onClose,
  icon,
  badges,
  actions,
  className
}: {
  readonly id: string
  readonly title: string
  readonly closeLabel: string
  readonly disabled?: boolean
  readonly onClose: () => void
  readonly icon?: IconId
  readonly badges?: ReactNode
  readonly actions?: ReactNode
  readonly className?: string
}) {
  const { inWindow, platform, maximizable, maximized, toggleMaximize } = useDialogWindow()
  const onDoubleClick = maximizable ? (event: MouseEvent<HTMLDivElement>) => {
    if (disabled) return
    const target = event.target as { closest?: (selector: string) => unknown } | null
    if (target?.closest?.('button, input, select, textarea, a, [role="button"]')) return
    toggleMaximize()
  } : undefined

  const left = (icon || badges)
    ? <div className="dialog-titlebar-group">
      {icon && <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name={icon} /></span>}
      <h2 id={id}>{title}</h2>
      {badges}
    </div>
    : <h2 id={id}>{title}</h2>

  // macOS's traffic lights sit in the title bar; elsewhere the window is frameless and the page draws its window buttons.
  if (inWindow) {
    const titlebarClass = className ? `dialog-titlebar ${className}` : 'dialog-titlebar'
    const hasTrailingGroup = Boolean(actions) || (platform !== 'darwin' && maximizable)
    return <div className={titlebarClass} data-platform={platform} onDoubleClick={onDoubleClick}>
      {left}
      {hasTrailingGroup ? <div className="dialog-window-controls">
        {actions && <div className="dialog-window-actions">{actions}</div>}
        {platform !== 'darwin' && maximizable && <button
          type="button"
          className="dialog-window-control"
          aria-label={maximized ? 'Restore Window' : 'Maximize Window'}
          title={maximized ? 'Restore' : 'Maximize'}
          disabled={disabled}
          onClick={toggleMaximize}
        >
          <Icon name={maximized ? 'chrome-restore' : 'chrome-maximize'} />
        </button>}
        {platform !== 'darwin' && <button
          type="button"
          className="dialog-window-close"
          aria-label={closeLabel}
          disabled={disabled}
          onClick={onClose}
        >
          <Icon name="close" />
        </button>}
      </div> : (platform !== 'darwin' && <button
        type="button"
        className="dialog-window-close"
        aria-label={closeLabel}
        disabled={disabled}
        onClick={onClose}
      >
        <Icon name="close" />
      </button>)}
    </div>
  }

  const headingClass = className ? `connection-heading ${className}` : 'connection-heading'
  return <div className={headingClass} onDoubleClick={onDoubleClick}>
    {left}
    {(actions || maximizable) ? <div className="dialog-heading-actions">
      {actions}
      {maximizable && <button
        type="button"
        className="icon-button"
        aria-label={maximized ? 'Restore Dialog' : 'Maximize Dialog'}
        title={maximized ? 'Restore' : 'Maximize'}
        disabled={disabled}
        onClick={toggleMaximize}
      >
        <Icon name={maximized ? 'chrome-restore' : 'chrome-maximize'} />
      </button>}
      <button type="button" className="icon-button" aria-label={closeLabel} disabled={disabled} onClick={onClose}>
        <Icon name="close" />
      </button>
    </div> : <button type="button" className="icon-button" aria-label={closeLabel} disabled={disabled} onClick={onClose}>
      <Icon name="close" />
    </button>}
  </div>
}
