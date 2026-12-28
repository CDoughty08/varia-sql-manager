import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { dialogLimits, dialogWindowKinds, type DialogWindowKind } from '../../../shared/popouts'
import type { Platform } from '../../../shared/commands/keybindings'
import type { IconId } from '../../../shared/icons'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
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

/**
 * The size a dialog window opens at (in CSS pixels, scaled by main into screen DIPs): the size the user last left it
 * (resizable kinds only), else its kind's default, within its minimum and the screen. If the remembered size would
 * exceed the current screen work area (in screen DIPs, adjusted for `zoom`, e.g. saved on a large external display and
 * reopened on a smaller laptop or at higher zoom), it resets safely to the default instead of stretching full width.
 */
export function dialogWindowSize(kind: DialogWindowKind, screen: Size, stored: string | null | undefined = storage()?.getItem(storageKey(kind)), zoom = 1): Size {
  const limits = dialogWindowKinds[kind], scale = safeScale(zoom)
  const maxWidth = Math.max(limits.minWidth, Math.floor((screen.width - 32) / scale))
  const maxHeight = Math.max(limits.minHeight, Math.floor((screen.height - 32) / scale))
  let width: number = limits.width, height: number = limits.height
  if (limits.resizable && stored) {
    try {
      const value = JSON.parse(stored) as Partial<Size>
      if (safeDim(value.width) && safeDim(value.height) && value.width <= maxWidth && value.height <= maxHeight) {
        width = value.width; height = value.height
      }
    } catch { /* A damaged cache entry is ignored. */ }
  }
  return { width: fitSize(width, limits.minWidth, maxWidth), height: fitSize(height, limits.minHeight, maxHeight) }
}

/**
 * Centred over the anchor window (active popout or main window): `x` and `y` are in screen DIPs (matching `screenX` /
 * `outerWidth` and `scaleBounds`, clamped to `availTop` so a maximized Windows anchor with `screenY = -8` never places
 * the dialog above the work area), while `width` and `height` remain in CSS pixels (scaled by `zoom` in main, at least
 * `minDip` when zoomed out).
 */
export interface AnchorWindow {
  readonly screenX: number
  readonly screenY: number
  readonly outerWidth: number
  readonly outerHeight: number
  readonly screen?: { readonly availWidth?: number; readonly availHeight?: number; readonly availTop?: number }
}

export function centredBounds(anchor: AnchorWindow, size: Size, zoom = 1, minDip?: Size): Size & { x: number; y: number } {
  const scale = safeScale(zoom)
  const dipWidth = Math.max(minDip?.width ?? 0, Math.round(size.width * scale))
  const dipHeight = Math.max(minDip?.height ?? 0, Math.round(size.height * scale))
  const availTop = typeof anchor.screen?.availTop === 'number' && Number.isFinite(anchor.screen.availTop) ? Math.round(anchor.screen.availTop) : undefined
  const rawY = Math.round(anchor.screenY + Math.max(0, (anchor.outerHeight - dipHeight) / 2))
  return {
    x: Math.round(anchor.screenX + (anchor.outerWidth - dipWidth) / 2),
    y: availTop !== undefined ? Math.max(availTop, rawY) : rawY,
    ...size
  }
}

/**
 * Full window bounds for a dialog window: restores the user's saved position and size when both remain valid and fit
 * within the current screen; otherwise falls back to centred (and default size if the saved size was too large).
 */
export function dialogWindowBounds(
  kind: DialogWindowKind,
  main: AnchorWindow,
  screen: Size,
  stored: string | null | undefined = storage()?.getItem(storageKey(kind)),
  zoom = 1
): WindowBounds {
  const limits = dialogWindowKinds[kind], size = dialogWindowSize(kind, screen, stored, zoom)
  if (limits.resizable && stored) {
    try {
      const value = JSON.parse(stored) as { x?: unknown; y?: unknown; width?: unknown; height?: unknown }
      // A resized dialog may no longer fit at its saved position, including when a minimum grew.
      if (value.width === size.width && value.height === size.height && safeCoord(value.x) && safeCoord(value.y)) {
        return { x: value.x, y: value.y, ...size, positioned: true }
      }
    } catch { /* Ignored below. */ }
  }
  return { ...centredBounds(main, size, zoom, { width: limits.minWidth, height: limits.minHeight }), positioned: false }
}

/** Remembers a resizable dialog window's size and, when finite integers are provided, its screen coordinates. */
export function rememberDialogWindowBounds(kind: DialogWindowKind, bounds: { readonly x?: number; readonly y?: number; readonly width: number; readonly height: number }): void {
  const limits = dialogWindowKinds[kind]
  if (!limits.resizable) return
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width < limits.minWidth || bounds.height < limits.minHeight) return
  const payload: { width: number; height: number; x?: number; y?: number } = { width: Math.round(bounds.width), height: Math.round(bounds.height) }
  if (typeof bounds.x === 'number' && Number.isFinite(bounds.x) && typeof bounds.y === 'number' && Number.isFinite(bounds.y)) {
    const x = Math.round(bounds.x), y = Math.round(bounds.y)
    if (safeCoord(x) && safeCoord(y)) { payload.x = x; payload.y = y }
  }
  try { storage()?.setItem(storageKey(kind), JSON.stringify(payload)) } catch { /* Storage blocked or full. */ }
}

/** Remembers a resizable dialog window's size for the next time it opens. */
export function rememberDialogWindowSize(kind: DialogWindowKind, size: Size): void {
  rememberDialogWindowBounds(kind, size)
}

interface Host { readonly child: Window; readonly name: string; readonly root: HTMLElement; readonly openedSize: Size; dispose(): void }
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
  anchor?: Window
): Host | undefined {
  const hostAnchor = anchor && !anchor.closed ? anchor : (windows.active?.() ?? window)
  const screen = {
    width: hostAnchor.screen?.availWidth || window.screen.availWidth,
    height: hostAnchor.screen?.availHeight || window.screen.availHeight
  }
  const limits = dialogWindowKinds[kind], minDip: Size = { width: limits.minWidth, height: limits.minHeight }
  const zoom = pageZoomFactor()
  const first = dialogWindowBounds(kind, hostAnchor, screen, undefined, zoom)
  let openedSize: Size = { width: first.width, height: first.height }
  let opened = openWindowWithBounds(kind, first)
  if (!opened && first.positioned) opened = openWindowWithBounds(kind, centredBounds(hostAnchor, openedSize, zoom, minDip))
  if (!opened) {
    const fallbackSize = dialogWindowSize(kind, screen, null, zoom)
    if (fallbackSize.width !== first.width || fallbackSize.height !== first.height) {
      openedSize = fallbackSize
      opened = openWindowWithBounds(kind, centredBounds(hostAnchor, fallbackSize, zoom, minDip))
    }
  }
  if (!opened) return undefined
  const { child, name } = opened
  let prepared: ReturnType<typeof preparePopoutDocument> | undefined, attached: { dispose(): void } | undefined
  try {
    prepared = preparePopoutDocument(child, document, title ?? dialogWindowKinds[kind].title)
    prepared.root.className = 'dialog-window-root'
    child.document.body.className = 'popout-body dialog-window-body'
    // `workbench.attachWindow(child, workspace)` registers the child window with Monaco's multi-window registry
    // (`registerMonacoWindow`), keybindings, menus, focus tracking, and reduced-motion observers, and disposes them all on close.
    attached = attach(child)
  } catch {
    prepared?.dispose(); attached?.dispose(); if (!child.closed) child.close()
    return undefined
  }
  const frame = prepared, listeners = attached
  return { child, name, root: frame.root, openedSize, dispose: () => { listeners.dispose(); frame.dispose() } }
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
  openedSize: Size,
  platform: Platform,
  zoom = pageZoomFactor()
): { x?: number; y?: number; width: number; height: number } {
  const scale = safeScale(zoom), limits = dialogWindowKinds[kind]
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
    if (!staleZoom && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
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
  // When zoomed out, main clamps post-scale DIPs up to minWidth/minHeight; preserve the pre-clamp CSS size unless the
  // user explicitly resized larger, so resetting zoom to 100% does not reopen bloated.
  if (scale < 1) {
    const dipW = outerW !== undefined ? outerW - winInset * 2 : Math.round(width * scale)
    const dipH = outerH !== undefined ? outerH - winInset : Math.round(height * scale)
    if (Math.round(openedSize.width * scale) < limits.minWidth && dipW <= limits.minWidth + 2) width = openedSize.width
    if (Math.round(openedSize.height * scale) < limits.minHeight && dipH <= limits.minHeight + 2) height = openedSize.height
  }
  return { ...x !== undefined && y !== undefined ? { x, y } : {}, width, height }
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
 * window forward whenever it changes (Tools › Options… again while it is open).
 */
export default function DialogWindow({
  kind,
  title,
  backdropClassName,
  onBackdropMouseDown,
  onClose,
  raise,
  children
}: {
  readonly kind: DialogWindowKind
  readonly title?: string
  readonly backdropClassName?: string
  readonly onBackdropMouseDown?: () => void
  readonly onClose: () => void
  readonly raise?: unknown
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
  const titleRef = useRef(title)
  titleRef.current = title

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
    const opened = workbench?.dialogWindows
      ? openHost(kind, target => workbench.attachWindow(target, openerWorkspace), titleRef.current, opener)
      : undefined
    maximizeSeqRef.current++
    togglingMaximizeRef.current = false
    maximizedRef.current = false
    maximizedSizeRef.current = undefined
    setMaximized(false)
    hostRef.current = opened ?? null
    setHost(opened ?? null)
    if (!opened) return undefined
    const { child, openedSize } = opened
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
      const current = readChildBounds(child, kind, openedSize, platform)
      const encoded = JSON.stringify(current)
      if (encoded === lastSnapshot) return
      lastSnapshot = encoded
      rememberDialogWindowBounds(kind, current)
    }
    cancelSaveTimerRef.current = cancelPendingSave
    saveNowRef.current = saveNow
    // Once, whichever notices first (pagehide or the poll): a dialog still open after it (saving or confirming unsaved
    // edits) moves over the main window.
    const closed = () => {
      if (closing) return
      closing = true
      clearInterval(poll)
      cancelPendingSave()
      saveNow()
      disposeOpened()
      fellBack.current = true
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
    child.addEventListener('blur', saveNow)
    // A window torn down without its pagehide (by the OS, or a crash), which popouts watch for the same way, plus periodic position capture.
    poll = setInterval(() => {
      if (child.closed) closed()
      else { syncMaximized(); saveNow() }
    }, 1000)
    return () => {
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
      child.removeEventListener('blur', saveNow)
      disposeOpened()
      if (!child.closed) child.close()
      // The main window takes the keyboard back for the focus the dialog returns, when the dialog opened from it;
      // a parent dialog window (e.g. SsisEditorModal -> ExpressionEditorModal) regains focus directly.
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
  }, [host])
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
  const backdropClasses = backdropClassName ? `modal-backdrop ${backdropClassName}` : 'modal-backdrop'
  return <DialogWindowContext.Provider value={state}>
    {host ? createPortal(children, host.root) : <div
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
          aria-label={maximized ? 'Restore window' : 'Maximize window'}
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
        aria-label={maximized ? 'Restore dialog' : 'Maximize dialog'}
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
