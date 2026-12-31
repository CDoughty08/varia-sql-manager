import type { WindowRect } from '../shared/contracts'
import { anyPopoutWindowName, dialogCoordinate, dialogLimits, dialogOverlap, dialogWindowKind, dialogWindowKinds, editorPopoutLimits, editorPopoutWindowName, minimumCssLength, popoutLimits, popoutWindowName, type DialogWindowKind } from '../shared/popouts'
import { windowControls } from '../shared/theme/metrics'
import type { NativeThemeLike } from './appearance'
import { nextActivationSequence, UserActivation } from './window-roles'

export interface Bounds { x: number; y: number; width: number; height: number }
/** The window-open details main sees for a page's `window.open` (Electron's `HandlerDetails`, the fields used here). */
export interface OpenDetails { readonly url: string; readonly frameName: string; readonly features: string; readonly disposition: string }

const featurePattern = /^left=(-?\d{1,6}),top=(-?\d{1,6}),width=(\d{1,5}),height=(\d{1,5})$/
/**
 * The bounds a popout request asks for, or undefined when it is not one: only a new `about:blank` window with Varia's
 * popout name and exactly `left`, `top`, `width` and `height`, as `DockWorkspace` in the renderer opens it. Anything else the
 * page opens is denied, as before. The size is in CSS pixels at the page's `zoom`, and at least the minimum there.
 */
export function popoutRequest(details: OpenDetails, zoom = 1): Bounds | undefined {
  if (details.url !== 'about:blank' || details.disposition !== 'new-window' || !popoutWindowName.test(details.frameName)) return undefined
  const match = featurePattern.exec(details.features)
  if (!match) return undefined
  const [x, y, width, height] = match.slice(1).map(Number)
  if (width < minimumCssLength(popoutLimits.minWidth, zoom) || height < minimumCssLength(popoutLimits.minHeight, zoom) || width > popoutLimits.maxSize || height > popoutLimits.maxSize) return undefined
  return { x, y, width, height }
}

/**
 * The bounds an OS query editor popout request asks for, or undefined when it is not one: only a new `about:blank`
 * window named `varia-editor-<uuid>` with exact `left`, `top`, `width` and `height` within `editorPopoutLimits` at `zoom`.
 */
export function editorPopoutRequest(details: OpenDetails, zoom = 1): Bounds | undefined {
  if (details.url !== 'about:blank' || details.disposition !== 'new-window' || !editorPopoutWindowName.test(details.frameName)) return undefined
  const match = featurePattern.exec(details.features)
  if (!match) return undefined
  const [x, y, width, height] = match.slice(1).map(Number)
  if (width < minimumCssLength(editorPopoutLimits.minWidth, zoom) || height < minimumCssLength(editorPopoutLimits.minHeight, zoom) || width > editorPopoutLimits.maxSize || height > editorPopoutLimits.maxSize) return undefined
  return { x, y, width, height }
}

/**
 * The kind and bounds a dialog window request asks for, or undefined when it is not one: a new `about:blank` window named
 * `varia-dialog-<kind>-<uuid>` with exactly `left`, `top`, `width` and `height`, at least its kind's minimum size at `zoom`.
 */
export function dialogRequest(details: OpenDetails, zoom = 1): { readonly kind: DialogWindowKind; readonly bounds: Bounds } | undefined {
  const kind = dialogWindowKind(details.frameName)
  if (details.url !== 'about:blank' || details.disposition !== 'new-window' || !kind) return undefined
  const match = featurePattern.exec(details.features)
  if (!match) return undefined
  const [x, y, width, height] = match.slice(1).map(Number), limits = dialogWindowKinds[kind]
  if (width < minimumCssLength(limits.minWidth, zoom) || height < minimumCssLength(limits.minHeight, zoom) || width > dialogLimits.maxSize || height > dialogLimits.maxSize) return undefined
  return { kind, bounds: { x, y, width, height } }
}

/** Whether enough of `bounds` lies on one display's work area to grab the window there: its top strip, at least. */
export function onDisplay(bounds: Bounds, workAreas: readonly Bounds[], grab: { readonly grabWidth: number; readonly grabHeight: number } = popoutLimits): boolean {
  return workAreas.some(area => {
    const width = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
    const top = bounds.y >= area.y && bounds.y < area.y + area.height - grab.grabHeight
    return width >= grab.grabWidth && top
  })
}

/** Scales CSS-pixel size to screen DIPs (position is already in screen DIPs), enforcing post-scale min/max bounds so zoom cannot bypass limits or distort onDisplay(). */
function fittedBounds(requested: Bounds, factor: number, limits: { readonly minWidth: number; readonly minHeight: number; readonly maxSize: number }): Bounds | undefined {
  const scaled = scaleBounds(requested, factor)
  if (scaled.width > limits.maxSize || scaled.height > limits.maxSize) return undefined
  return { x: scaled.x, y: scaled.y, width: Math.max(scaled.width, limits.minWidth), height: Math.max(scaled.height, limits.minHeight) }
}

/** Electron's zoom factor for a zoom level (each level is 20 %). */
export const zoomFactor = (level: number): number => Math.pow(1.2, level)
/** Scales a requested window's CSS-pixel size to screen DIPs at the page's zoom factor, leaving its screen-DIP position unchanged. */
export function scaleBounds(bounds: Bounds, factor: number): Bounds {
  const scale = Number.isFinite(factor) && factor > 0 ? factor : 1
  return { x: bounds.x, y: bounds.y, width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale) }
}

/** The parts of a popout `BrowserWindow` the registry uses, so tests can pass a fake. */
export interface PopoutWindow<W = unknown> {
  readonly id: number
  isDestroyed(): boolean
  isFocused(): boolean
  isMinimized(): boolean
  isMaximized?(): boolean
  maximize?(): void
  unmaximize?(): void
  isVisible?(): boolean
  getBounds?(): Bounds
  getContentBounds?(): Bounds
  setContentSize?(width: number, height: number): void
  setPosition?(x: number, y: number): void
  /** Shows (restores) the window without activating it. */
  showInactive(): void
  /** Restores a minimized window; macOS and some Linux window managers do it only this way, which may activate it. */
  restore(): void
  /** Puts the window on top of the others without activating it. */
  moveTop(): void
  destroy(): void
  setMenuBarVisibility(visible: boolean): void
  setAutoHideMenuBar(hide: boolean): void
  /** A dialog window stays above the main window and goes with it (BrowserWindow has both; test fakes may leave them out). */
  setParentWindow?(parent: W | null): void
  /** Activates the window (BrowserWindow has it; test fakes may leave it out). */
  focus?(): void
  on(event: 'closed' | 'focus' | 'restore' | 'show', listener: () => void): void
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): void
  once(event: 'focus', listener: () => void): void
  removeListener(event: 'focus', listener: () => void): void
  readonly webContents: {
    setWindowOpenHandler(handler: () => { action: 'deny' }): void
    on(event: 'will-navigate' | 'will-frame-navigate' | 'will-redirect', listener: (event: { preventDefault(): void }) => void): void
    on(event: 'input-event', listener: (event: unknown, input: { type: string }) => void): void
    on(event: 'zoom-changed' | 'destroyed' | 'did-navigate' | 'dom-ready' | 'did-finish-load' | 'will-prevent-unload', listener: () => void): void
    isDestroyed?(): boolean
    setZoomLevel(level: number): void
    getZoomLevel(): number
    focus?(): void
    isDevToolsFocused?(): boolean
  }
}

/**
 * The windows the trusted page opened for its popped-out panels. Each is the page's own same-origin `about:blank` child:
 * it runs in the page's renderer, inside the same sandbox and isolation, has no preload (so no `window.varia` and no IPC
 * of its own: `trusted()` still accepts only the main window's main frame), denies popups and navigation, and goes when
 * the page that opened it reloads, crashes or closes, since its content is that page's.
 */
/** Explicit, not inherited: no preload, the same sandbox and isolation, no Node, and no test arguments. */
const childPreferences = { preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, additionalArguments: [], devTools: true } as const
/** What main passes for every window the page opens: its background and whether it shows. */
export interface WindowBase { readonly backgroundColor: string; readonly show: boolean }
/** How long an allowed popout counts against the limit before Electron creates it. */
const pendingMs = 10_000
/** How long after a restore a popout that takes focus gives it back: macOS activates it only once its animation ends. */
export const restoreFocusMs = 2000

/** How long after 'closed' Electron may still be tearing a window down (`settled`). */
const teardownMs = 500

/** A window `open` allowed: when, by which frame name, and where it was asked for: its outer position and content size in screen DIPs. */
interface PendingPopout { readonly at: number; readonly name: string; readonly bounds: Bounds }

type TrackedWindowKind = 'panel' | 'editor' | 'dialog'

interface TrackedWindow<W> {
  window: W
  activation: UserActivation
  focusSeq: number
  zSeq: number
  kind: TrackedWindowKind
  name?: string
  dialog?: DialogWindowKind
  parentId?: number
}

export class PopoutWindows<W extends PopoutWindow<W>> {
  private readonly windows = new Map<number, TrackedWindow<W>>()
  /** When each allowed panel popout that Electron has not created yet was allowed: they count against the panel limit. */
  private panelPending: PendingPopout[] = []
  /** When each allowed OS query popout that Electron has not created yet was allowed: they count against the editor limit. */
  private editorPending: PendingPopout[] = []
  /** Dialog windows allowed and not yet adopted, counted against the dialog limit. */
  private dialogPending: (PendingPopout & { readonly kind: DialogWindowKind })[] = []
  /** Native modal dialogs currently parented on a tracked popout (by window id), guarding it from closing underneath them. */
  private readonly dialogOwners = new Map<number, number>()
  /** Popouts detached by `closeAll()` while parenting an open native modal dialog; destroyed as soon as their dialog settles. */
  private readonly retiringDialogs = new Map<number, W>()
  /** Until when a child window that closed may still be torn down natively, and the work held until then (`settled`). */
  private quietUntil = 0
  private held?: () => void
  private holdTimer?: ReturnType<typeof setTimeout>
  constructor(private readonly options: {
    readonly platform: NodeJS.Platform
    /** The displays' work areas now, where a restored window must still land. */
    workAreas(): readonly Bounds[]
    /** The main window's zoom, which every popout shares. */
    zoomLevel(): number
    /** Sets the main window's zoom: a popout zoomed by Ctrl+wheel or a pinch takes the main window, and so every popout, with it. */
    setZoomLevel(level: number): void
    /** Called when the first popout opens and when the last one goes. */
    changed(open: number): void
    /** The clock pending windows expire by (tests pass their own). */
    now?(): number
    /** The main window, which a dialog window is kept above. */
    parent?(): W | undefined
    /** When the main window last took focus, on `nextActivationSequence`'s clock: a closing dialog hands activation to the newer of it and a popout. */
    parentFocusSeq?(): number
    /** While true (quit/session-end in progress before approval), hold OS close on popouts so they do not collapse into Main before session capture. */
    holdClose?(): boolean
    /** Optional OS window icon path (used on Windows and Linux for main, popout and dialog windows). */
    readonly icon?: string
  }) {}
  private now(): number { return this.options.now?.() ?? Date.now() }

  /** `allow` with the window's options for a popout, query editor popout, or dialog window request on a display; `deny` for anything else. */
  open(details: OpenDetails, base: WindowBase): { action: 'deny' } | { action: 'allow'; overrideBrowserWindowOptions: Record<string, unknown> } {
    const zoom = zoomFactor(this.options.zoomLevel())
    const dialog = dialogRequest(details, zoom)
    if (dialog) return this.openDialog(details.frameName, dialog.kind, dialog.bounds, base)
    const editorRequested = editorPopoutRequest(details, zoom)
    if (editorRequested) return this.openEditorPopout(details.frameName, editorRequested, base)
    const requested = popoutRequest(details, zoom)
    if (!requested) return { action: 'deny' }
    // Size is in CSS pixels (scaled by zoom to screen DIPs); position is already in screen DIPs.
    const bounds = fittedBounds(requested, zoom, popoutLimits)
    if (!bounds) return { action: 'deny' }
    // An allowed window Electron failed to create never arrives: it stops counting after a while.
    const now = this.now()
    this.panelPending = this.panelPending.filter(({ at }) => now - at < pendingMs)
    if (this.popoutCount() + this.panelPending.length >= popoutLimits.maxWindows || !onDisplay(bounds, this.options.workAreas(), popoutLimits)) return { action: 'deny' }
    this.panelPending.push({ at: now, name: details.frameName, bounds })
    return { action: 'allow', overrideBrowserWindowOptions: {
      ...bounds, useContentSize: true, minWidth: popoutLimits.minWidth, minHeight: popoutLimits.minHeight, show: base.show, backgroundColor: base.backgroundColor,
      autoHideMenuBar: false, title: 'Varia SQL Manager',
      ...this.options.icon ? { icon: this.options.icon } : {},
      webPreferences: childPreferences
    } }
  }
  private popoutCount(): number { return [...this.windows.values()].filter(item => item.kind === 'panel' && !item.window.isDestroyed()).length }
  private editorCount(): number { return [...this.windows.values()].filter(item => item.kind === 'editor' && !item.window.isDestroyed()).length }
  private openEditorPopout(name: string, requested: Bounds, base: WindowBase): { action: 'deny' } | { action: 'allow'; overrideBrowserWindowOptions: Record<string, unknown> } {
    const bounds = fittedBounds(requested, zoomFactor(this.options.zoomLevel()), editorPopoutLimits)
    if (!bounds) return { action: 'deny' }
    const now = this.now()
    this.editorPending = this.editorPending.filter(({ at }) => now - at < pendingMs)
    if (this.editorCount() + this.editorPending.length >= editorPopoutLimits.maxWindows || !onDisplay(bounds, this.options.workAreas(), editorPopoutLimits)) return { action: 'deny' }
    this.editorPending.push({ at: now, name, bounds })
    return { action: 'allow', overrideBrowserWindowOptions: {
      ...bounds, useContentSize: true, minWidth: editorPopoutLimits.minWidth, minHeight: editorPopoutLimits.minHeight, show: base.show, backgroundColor: base.backgroundColor,
      autoHideMenuBar: false, title: 'Varia SQL Manager',
      ...this.options.icon ? { icon: this.options.icon } : {},
      webPreferences: childPreferences
    } }
  }
  /**
   * A dialog window (the page shows one of each kind; a bounded few, so one can open while the last closes), on a display,
   * kept above the main window by `adopt`. macOS keeps its traffic lights in the page's title bar; elsewhere the window is
   * frameless and the page draws the title bar and its close button, in the theme's colours with nothing to keep in step.
   */
  private openDialog(name: string, kind: DialogWindowKind, requested: Bounds, base: WindowBase): { action: 'deny' } | { action: 'allow'; overrideBrowserWindowOptions: Record<string, unknown> } {
    const limits = dialogWindowKinds[kind], controls = windowControls()
    const scaled = fittedBounds(requested, zoomFactor(this.options.zoomLevel()), { minWidth: limits.minWidth, minHeight: limits.minHeight, maxSize: dialogLimits.maxSize })
    if (!scaled) return { action: 'deny' }
    const open = [...this.windows.values()].filter(item => item.dialog && !item.window.isDestroyed())
    const now = this.now()
    this.dialogPending = this.dialogPending.filter(item => now - item.at < pendingMs)
    const ofKind = open.filter(item => item.dialog === kind).length + this.dialogPending.filter(item => item.kind === kind).length
    if (ofKind >= dialogLimits.perKind || open.length + this.dialogPending.length >= dialogLimits.maxWindows) return { action: 'deny' }
    // A saved monitor may have changed since the renderer last saw it. Only fit already admissible requests.
    const areas = this.options.workAreas()
    if (!onDisplay(scaled, areas)) return { action: 'deny' }
    const area = areas.reduce((best, next) => dialogOverlap(scaled, next) > dialogOverlap(scaled, best) ? next : best)
    const width = Math.min(scaled.width, area.width), height = Math.min(scaled.height, area.height)
    const bounds = {
      x: dialogCoordinate(scaled.x, width, area.x, area.width),
      y: dialogCoordinate(scaled.y, height, area.y, area.height), width, height
    }
    this.dialogPending.push({ at: now, name, bounds, kind })
    return { action: 'allow', overrideBrowserWindowOptions: {
      ...bounds, useContentSize: true, minWidth: Math.min(width, limits.minWidth), minHeight: Math.min(height, limits.minHeight),
      show: base.show, backgroundColor: base.backgroundColor,
      title: limits.title, resizable: limits.resizable, minimizable: false, maximizable: Boolean(limits.maximizable), fullscreenable: false, autoHideMenuBar: false,
      ...this.options.icon ? { icon: this.options.icon } : {},
      ...this.options.platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: controls.trafficLights } : { frame: false },
      webPreferences: childPreferences
    } }
  }

  /** Takes a window `open` allowed: it denies popups and navigation, counts its own input for Paste, and shares the zoom.
   *  `name` is the frame name the page opened it with (`varia-popout-<uuid>` or `varia-editor-<uuid>`), by which the page asks to raise it. */
  adopt(window: W, name?: string): void {
    const activation = new UserActivation()
    const dialog = name === undefined ? undefined : dialogWindowKind(name)
    const isEditor = !dialog && name !== undefined && editorPopoutWindowName.test(name)
    const kind: TrackedWindowKind = dialog ? 'dialog' : isEditor ? 'editor' : 'panel'
    const pending: PendingPopout[] = dialog ? this.dialogPending : isEditor ? this.editorPending : this.panelPending
    const index = pending.findIndex(item => item.name === name), found = pending[index]
    const asked = found && this.now() - found.at < pendingMs ? found.bounds : undefined
    // One adopted under another name still used up one that was allowed.
    pending.splice(Math.max(0, index), 1)
    const id = window.id
    const seq = nextActivationSequence()
    const parentId = dialog ? this.resolveDialogParentId(window) : undefined
    const tracked: TrackedWindow<W> = {
      window,
      activation,
      focusSeq: window.isFocused() ? seq : 0,
      zSeq: seq,
      kind,
      ...name !== undefined && (anyPopoutWindowName(name) || dialog) ? { name } : {},
      ...dialog ? { dialog } : {},
      ...parentId !== undefined ? { parentId } : {}
    }
    this.windows.set(id, tracked)
    window.on('focus', () => { tracked.focusSeq = nextActivationSequence(); tracked.zSeq = tracked.focusSeq })
    window.on('restore', () => { tracked.zSeq = nextActivationSequence() })
    window.on('show', () => { tracked.zSeq = nextActivationSequence() })
    let detached: TrackedWindow<W>[] = []
    if (kind !== 'dialog') {
      window.on('close', event => {
        if (this.options.holdClose?.() || this.hasAttachedDialog(window)) {
          event.preventDefault()
          return
        }
        detached = this.detachChildDialogs(id)
      })
    }
    const contents = window.webContents
    // The page holds a popout's close to ask about edits in one of its dialog windows, which stay its own meanwhile.
    if (kind !== 'dialog') contents.on('will-prevent-unload', () => {
      for (const item of detached) {
        if (item.window.isDestroyed()) continue
        item.parentId = id
        item.window.setParentWindow?.(window)
      }
      detached = []
    })
    if (dialog) {
      const parent = (parentId !== undefined ? this.windows.get(parentId)?.window : undefined) ?? this.options.parent?.()
      if (parent && !parent.isDestroyed()) window.setParentWindow?.(parent)
      // The OS picks the next window when the active one goes, and may pick another app's (Connect left Varia behind), so
      // the Varia window the user was in takes activation first. The contents go before the native window on every close.
      if (this.options.platform !== 'darwin') {
        const handBack = () => {
          if (window.isDestroyed() || !window.isFocused()) return
          const target = this.handBackTarget(window)
          if (target && !target.isFocused()) target.focus?.()
        }
        contents.on('destroyed', handBack)
      }
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect'] as const) contents.on(event, navigation => navigation.preventDefault())
    contents.on('input-event', (_event, input) => activation.note(input.type))
    // The application menu stays hidden, as on the main window; it still serves Electron's role keys there.
    if (this.options.platform !== 'darwin') { window.setAutoHideMenuBar(false); window.setMenuBarVisibility(false) }
    if (asked && !window.isDestroyed()) this.placeAsAsked(window, asked, !dialog && this.options.platform !== 'darwin')
    const syncZoom = () => {
      if (!window.isDestroyed() && !contents.isDestroyed?.()) contents.setZoomLevel(this.options.zoomLevel())
    }
    syncZoom()
    // Chromium resets a new about:blank child's zoom when it commits (inheriting whatever zoom HostZoomMap last kept
    // for about:blank), and preparePopoutDocument's document.write/close can re-commit; re-apply main's live zoom.
    for (const event of ['did-navigate', 'dom-ready', 'did-finish-load'] as const) contents.on(event, syncZoom)
    // Chromium's own zoom (Ctrl+wheel, a pinch) changes one window: every window takes it, so they stay alike.
    contents.on('zoom-changed', () => setImmediate(() => {
      if (window.isDestroyed() || contents.isDestroyed?.()) return
      const level = contents.getZoomLevel()
      this.options.setZoomLevel(level)
      this.zoom(level)
    }))
    window.on('closed', () => {
      this.detachChildDialogs(id)
      this.windows.delete(id)
      this.dialogOwners.delete(id)
      this.retiringDialogs.delete(id)
      this.options.changed(this.windows.size)
      this.quietUntil = this.now() + teardownMs
    })
    this.options.changed(this.windows.size)
  }
  /**
   * Gives a new window the bounds asked for, which `useContentSize: true` does not everywhere: hiding the menu bar hands
   * its height to the page at the next layout, fractional display scaling creates the window a few pixels larger, and on
   * Windows and macOS Electron takes `(x, y)` as the content's origin, shifting the window by its frame. The page saves
   * what it sees, so each would add up on every reopening. Until the window lays out again its content bounds do not show
   * the menu bar's height, so a window that had one (`hadMenuBar`) always gets its size.
   */
  private placeAsAsked(window: W, asked: Bounds, hadMenuBar: boolean): void {
    const content = window.getContentBounds?.()
    if (hadMenuBar || content && (content.width !== asked.width || content.height !== asked.height)) {
      window.setContentSize?.(asked.width, asked.height)
      // A fractional display scale rounds that up by a pixel or two. More is a window that has not been laid out yet (Linux).
      const got = window.getContentBounds?.() ?? asked, wide = got.width - asked.width, high = got.height - asked.height
      if ((wide || high) && Math.max(Math.abs(wide), Math.abs(high)) <= 3) window.setContentSize?.(asked.width - wide, asked.height - high)
    }
    const actual = window.getBounds?.()
    if (actual && (actual.x !== asked.x || actual.y !== asked.y)) window.setPosition?.(asked.x, asked.y)
  }
  /**
   * Resolves the owning popout window ID for a newly adopted dialog window:
   * - If an existing non-`child` dialog is focused/recent and has a live `parentId` popout, inherits that `parentId` (nested dialogs).
   * - Else picks the focused non-dialog popout, or the most recently focused/used non-dialog popout beating Main's `parentFocusSeq`
   *   (handling `show: true` activation timing where `child` itself may already be focused before `adopt()` runs).
   * - Returns `undefined` when Main Window is the parent.
   */
  private resolveDialogParentId(child: W): number | undefined {
    const isLivePopout = (candidateId: number | undefined): boolean => {
      if (candidateId === undefined) return false
      const target = this.windows.get(candidateId)
      return !!target && target.kind !== 'dialog' && !target.window.isDestroyed()
    }

    for (const item of this.windows.values()) {
      if (item.window === child || item.window.isDestroyed() || !item.window.isFocused()) continue
      if (item.kind === 'dialog') {
        if (isLivePopout(item.parentId)) return item.parentId
        return undefined
      }
      return item.window.id
    }

    const mainSeq = this.options.parentFocusSeq?.() ?? 0
    const childFocused = child.isFocused()
    const hasMainSeq = typeof this.options.parentFocusSeq === 'function'
    let bestSeq = mainSeq
    let bestParentId: number | undefined

    for (const item of this.windows.values()) {
      if (item.window === child || item.window.isDestroyed()) continue
      const recentSeq = item.activation.recent() ? item.activation.sequence : 0
      const focusFallbackSeq = childFocused && hasMainSeq ? item.focusSeq : 0
      const candidateSeq = Math.max(recentSeq, focusFallbackSeq)
      if (candidateSeq <= bestSeq) continue
      if (item.kind === 'dialog') {
        if (!item.window.isMinimized() && item.window.isVisible?.() !== false) {
          bestSeq = candidateSeq
          bestParentId = isLivePopout(item.parentId) ? item.parentId : undefined
        }
      } else if (!item.window.isMinimized() && item.window.isVisible?.() !== false) {
        bestSeq = candidateSeq
        bestParentId = item.window.id
      }
    }

    return bestParentId
  }
  /** Detaches any child dialog windows parented to `parentId` before that popout closes or docks back. */
  private detachChildDialogs(parentId: number): TrackedWindow<W>[] {
    const detached: TrackedWindow<W>[] = []
    for (const item of this.windows.values()) {
      if (item.kind !== 'dialog' || item.parentId !== parentId) continue
      item.parentId = undefined
      if (!item.window.isDestroyed()) item.window.setParentWindow?.(null)
      detached.push(item)
    }
    return detached
  }
  /** The window a closing dialog hands activation to: the main window, or a newer-focused open popout or dialog it opened from. */
  private handBackTarget(closing: W): W | undefined {
    const parent = this.options.parent?.()
    let best = parent && !parent.isDestroyed() ? parent : undefined, bestSeq = best ? this.options.parentFocusSeq?.() ?? 0 : -1
    for (const item of this.windows.values()) {
      if (item.window === closing || item.window.isDestroyed() || item.window.isMinimized() || item.window.isVisible?.() === false) continue
      if (item.focusSeq > bestSeq) { best = item.window; bestSeq = item.focusSeq }
    }
    return best
  }
  /** The focused popout, if one is focused, with its own record of the user's input and focus sequence. */
  focused(): { window: W; activation: UserActivation; focusSeq: number } | undefined { return [...this.windows.values()].find(item => !item.window.isDestroyed() && item.window.isFocused()) }
  /** Looks up an open tracked popout window by the frame name the page opened it with. */
  byName(name: string): { window: W; activation: UserActivation } | undefined {
    const item = [...this.windows.values()].find(value => value.name === name && !value.window.isDestroyed())
    return item ? { window: item.window, activation: item.activation } : undefined
  }
  /** The popout that most recently received trusted user input within the activation window, if any. */
  recent(): { window: W; activation: UserActivation } | undefined {
    let best: { window: W; activation: UserActivation } | undefined
    for (const item of this.windows.values()) {
      if (item.window.isDestroyed() || !item.activation.recent()) continue
      if (!best || item.activation.sequence > best.activation.sequence) best = item
    }
    return best
  }
  /** The most recently active non-dialog popout (panel or editor) within the activation window, if any. */
  private recentPopout(): { window: W; activation: UserActivation } | undefined {
    let best: { window: W; activation: UserActivation } | undefined
    for (const item of this.windows.values()) {
      if (item.kind === 'dialog' || item.window.isDestroyed() || !item.activation.recent()) continue
      if (!best || item.activation.sequence > best.activation.sequence) best = item
    }
    return best
  }
  /**
   * Resolves the parent window for a native OS dialog: the active editor/panel popout when the user is working in one
   * (never a transient frameless dialog window), falling back to `main`.
   */
  dialogParent(main?: { readonly window: W; readonly activation: UserActivation; readonly focusSeq: number }): W | undefined {
    const mainWindow = main && !main.window.isDestroyed() ? main.window : undefined
    const focused = [...this.windows.values()].find(item => !item.window.isDestroyed() && item.window.isFocused())
    const recent = this.recentPopout()
    if (focused) {
      const focusedSeq = Math.max(focused.focusSeq, focused.activation.sequence)
      if (recent && recent.window !== focused.window && recent.activation.sequence > focusedSeq && (!mainWindow || !main!.activation.recent() || recent.activation.sequence > main!.activation.sequence)) return recent.window
      if (focused.kind === 'dialog') {
        const dialogOwner = focused.parentId !== undefined ? this.windows.get(focused.parentId)?.window : undefined
        return dialogOwner && !dialogOwner.isDestroyed() ? dialogOwner : mainWindow
      }
      if (mainWindow && main!.activation.recent() && main!.activation.sequence > focusedSeq) return mainWindow
      return focused.window
    }
    if (mainWindow && mainWindow.isFocused()) {
      const mainSeq = Math.max(main!.focusSeq, main!.activation.sequence)
      if (recent && recent.activation.sequence > mainSeq) return recent.window
      return mainWindow
    }
    if (recent && (!mainWindow || (recent.activation.sequence > main!.activation.sequence && recent.activation.sequence > main!.focusSeq))) return recent.window
    return mainWindow
  }
  /** Marks a tracked popout as parenting an open native dialog until the returned callback runs, guarding it from closing underneath the dialog. */
  attachDialog(window: W): () => void {
    const id = window.id
    this.dialogOwners.set(id, (this.dialogOwners.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.dialogOwners.get(id) ?? 1) - 1
      if (next <= 0) {
        this.dialogOwners.delete(id)
        const retiring = this.retiringDialogs.get(id)
        if (retiring) {
          this.retiringDialogs.delete(id)
          if (!retiring.isDestroyed()) retiring.destroy()
        }
      } else {
        this.dialogOwners.set(id, next)
      }
    }
  }
  /** Whether `window` currently has an open native dialog attached. */
  hasAttachedDialog(window: W): boolean { return !window.isDestroyed() && (this.dialogOwners.get(window.id) ?? 0) > 0 }
  /** An explicit reveal in an editor window may activate it, including when restoring from minimized. */
  activateEditor(name: string): boolean {
    const item = [...this.windows.values()].find(entry => entry.kind === 'editor' && entry.name === name && !entry.window.isDestroyed())
    if (!item) return false
    const { window } = item
    if (window.isMinimized()) window.restore()
    if (window.isVisible?.() === false) window.showInactive()
    window.focus?.()
    window.webContents.focus?.()
    return true
  }

  /**
   * Brings the popout the page opened as `name` to the top, restoring it if minimized, without activating it: keyboard focus
   * stays where the user is (Search Objects' Reveal, from its hits, into a popped-out Object Explorer). False when there is none.
   * showInactive restores a minimized window on Windows, but macOS (and some Linux window managers) leave it minimized: there
   * it is restored, which may activate it, so `refocus` gives focus back to the window the user was in. Those restores finish
   * later (macOS animates, X11 reports its state late), so focus also goes back if the popout takes it within `restoreFocusMs`.
   */
  raise(name: string, refocus?: () => void): boolean {
    const item = [...this.windows.values()].find(value => value.name === name && !value.window.isDestroyed())
    if (!item) return false
    const window = item.window
    if (window.isMinimized()) window.showInactive()
    if (window.isMinimized()) {
      window.restore()
      if (refocus) {
        const back = () => { clearTimeout(timer); if (!window.isDestroyed()) { refocus(); window.moveTop(); item.zSeq = nextActivationSequence() } }
        const timer = setTimeout(() => { if (!window.isDestroyed()) window.removeListener('focus', back) }, restoreFocusMs)
        window.once('focus', back)
        refocus()
      }
    }
    window.moveTop()
    item.zSeq = nextActivationSequence()
    return true
  }
  /**
   * Visible, non-minimized Varia windows (Main Window + tracked popouts/dialogs) in top-to-bottom MRU z-order, with
   * authoritative Electron DIP bounds and zoom factors for cross-window drag & drop.
   */
  windowRects(main?: { readonly window: W; readonly zSeq: number }, options?: { readonly includeHidden?: boolean }): WindowRect[] {
    const includeHidden = options?.includeHidden === true
    const entries: { readonly rect: WindowRect; readonly rank: number; readonly zSeq: number; readonly focused: boolean }[] = []
    const mainRank = main && !main.window.isDestroyed() ? main.zSeq : -1
    const normalizeBounds = (window: W, rawBounds: Bounds, contentBounds: Bounds): Bounds => {
      // On Windows, BrowserWindow.getBounds() includes ~7-8 px invisible DWM resize borders on left/right/bottom
      // (and an 8 px top overhang when maximized); strip those while keeping any visible OS titlebar above contentBounds.y.
      if (this.options.platform !== 'win32') return rawBounds
      const invisibleLeft = Math.max(0, contentBounds.x - rawBounds.x)
      const rawTop = window.isMaximized?.() ? rawBounds.y + invisibleLeft : rawBounds.y
      const top = Math.min(rawTop, contentBounds.y)
      return { x: contentBounds.x, y: top, width: contentBounds.width, height: contentBounds.y + contentBounds.height - top }
    }
    const push = (name: string, window: W, zSeq: number, isDialog: boolean, parentId?: number) => {
      if (window.isDestroyed() || window.isMinimized()) return
      if (!includeHidden && window.isVisible && !window.isVisible()) return
      if (typeof window.getContentBounds !== 'function') return
      const contentBounds = window.getContentBounds()
      const rawBounds = typeof window.getBounds === 'function' ? window.getBounds() : contentBounds
      const bounds = normalizeBounds(window, rawBounds, contentBounds)
      const factor = zoomFactor(window.webContents.getZoomLevel())
      // Dialogs stay stacked above their parent window (owning popout when parentId is set, else Main) order-independently.
      const parentItem = parentId !== undefined ? this.windows.get(parentId) : undefined
      const parentRank = parentItem && !parentItem.window.isDestroyed() ? parentItem.zSeq : mainRank
      const rank = isDialog && parentRank >= 0 ? Math.max(zSeq, parentRank + 0.5) : zSeq
      entries.push({ rect: { name, contentBounds, bounds, zoomFactor: factor }, rank, zSeq, focused: window.isFocused() })
    }
    if (main) push('main', main.window, main.zSeq, false)
    for (const item of this.windows.values()) {
      if (item.name) push(item.name, item.window, item.zSeq, item.kind === 'dialog', item.parentId)
    }
    entries.sort((a, b) => (b.rank - a.rank) || ((b.focused ? 1 : 0) - (a.focused ? 1 : 0)) || (b.zSeq - a.zSeq))
    return entries.map(entry => entry.rect)
  }
  /**
   * Runs `work` now, or once no child window has closed within `teardownMs`; held work is replaced by newer work. Chromium
   * tells every window when the theme source changes, and Electron 45 crashes on a window it is still tearing down after
   * 'closed' (`settledNativeTheme`).
   */
  settled(work: () => void): void {
    const wait = this.quietUntil - this.now()
    if (wait <= 0) { this.held = undefined; work(); return }
    this.held = work
    if (this.holdTimer === undefined) this.holdTimer = setTimeout(() => this.release(), wait)
  }
  private release(): void {
    this.holdTimer = undefined
    const wait = this.quietUntil - this.now()
    if (wait > 0) { this.holdTimer = setTimeout(() => this.release(), wait); return }
    const work = this.held
    this.held = undefined
    work?.()
  }
  /** Every popout follows the main window's zoom. */
  zoom(level: number): void { for (const { window } of this.windows.values()) if (!window.isDestroyed() && !window.webContents.isDestroyed?.()) window.webContents.setZoomLevel(level) }
  get size(): number { return this.windows.size }
  /** Programmatically closes one of the page's tracked popouts (panel or editor), bypassing `holdClose` so close prompts never strand blank windows. Refuses while a native dialog is attached. */
  closeByName(name: string): boolean {
    const item = [...this.windows.values()].find(value => value.name === name && !value.window.isDestroyed())
    if (!item || item.kind === 'dialog' || this.hasAttachedDialog(item.window)) return false
    this.detachChildDialogs(item.window.id)
    item.window.destroy()
    return true
  }
  /** Toggles maximize/restore on a maximizable dialog window tracked by its `varia-dialog-<kind>-<uuid>` name. */
  toggleDialogMaximize(name: string): { readonly maximized: boolean } | undefined {
    const item = [...this.windows.values()].find(value => value.name === name && !value.window.isDestroyed())
    if (!item || item.kind !== 'dialog' || !item.dialog || !dialogWindowKinds[item.dialog].maximizable) return undefined
    const wasMaximized = Boolean(item.window.isMaximized?.())
    if (wasMaximized) item.window.unmaximize?.()
    else item.window.maximize?.()
    return { maximized: typeof item.window.isMaximized === 'function' ? Boolean(item.window.isMaximized()) : !wasMaximized }
  }
  /** The page that owns them is going (reload, crash, close): its popouts go at once, without asking.
   *  Dialog windows are destroyed first (preventing parent-before-child teardown crashes when a dialog is parented on a
   *  popout), and a popout currently parenting an open native modal dialog is detached and destroyed as soon as that
   *  dialog settles so Electron never destroys a parent HWND/NSWindow underneath an active OS modal dialog. */
  closeAll(): void {
    const had = this.windows.size > 0
    const ordered = [...this.windows.entries()].sort((a, b) => (a[1].kind === 'dialog' ? 0 : 1) - (b[1].kind === 'dialog' ? 0 : 1))
    for (const [id, item] of ordered) {
      const { window } = item
      if (window.isDestroyed()) { this.dialogOwners.delete(id); continue }
      if (item.kind !== 'dialog') this.detachChildDialogs(id)
      if ((this.dialogOwners.get(id) ?? 0) > 0) {
        this.retiringDialogs.set(id, window)
      } else {
        this.dialogOwners.delete(id)
        window.destroy()
      }
    }
    this.windows.clear()
    for (const id of [...this.dialogOwners.keys()]) if (!this.retiringDialogs.has(id)) this.dialogOwners.delete(id)
    this.panelPending = []
    this.editorPending = []
    this.dialogPending = []
    if (had) this.options.changed(0)
  }
}

/**
 * `nativeTheme` for the appearance service, whose theme source changes wait until no child window is being torn down
 * (`PopoutWindows.settled`). Reads see the newest mode at once; System mode's colours follow when the change lands, through
 * nativeTheme's 'updated'.
 */
export function settledNativeTheme(native: NativeThemeLike, windows: { settled(work: () => void): void }): NativeThemeLike {
  let held: NativeThemeLike['themeSource'] | undefined
  return {
    get themeSource() { return held ?? native.themeSource },
    set themeSource(mode) {
      held = mode
      windows.settled(() => { held = undefined; native.themeSource = mode })
    },
    get shouldUseDarkColors() { return native.shouldUseDarkColors }
  }
}
