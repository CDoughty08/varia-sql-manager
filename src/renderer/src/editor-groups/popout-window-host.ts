import type { EditorPopoutBounds } from '../../../shared/editor-groups'
import { editorPopoutLimits } from '../../../shared/popouts'
import type { WorkspaceId } from '../../../shared/workspace'
import { nextFrame } from '../core/frame'
import { firstFocus } from '../core/start-focus'
import type { Disposable } from '../core/types'
import type { PopoutWindowKind } from '../core/windows'
import { keptSize } from '../popouts/kept-size'
import { preparePopoutDocument, type PopoutDocument } from '../popouts/popout-document'
import { EditorStatusService } from '../services/editor-status'
import { clampPopoutCoordinate, clampPopoutSize } from './layout-bounds'
import type { EditorPopoutRecord } from './tab-document-host'

/** Current page zoom factor (e.g. 1.0 at 100%, 1.2 at +1 level), used to convert screen DIPs to CSS pixels for window.open. */
export function pageZoomFactor(): number {
  const raw = typeof window.varia?.zoomFactor === 'function' ? window.varia.zoomFactor() : 1
  return Number.isFinite(raw) && raw > 0 ? raw : 1
}

export function popoutSize(sourceRoot: HTMLElement | undefined, scale: number): { readonly width: number; readonly height: number } {
  const sourceWin = sourceRoot?.ownerDocument.defaultView ?? window
  const screen = sourceWin.screen as Screen & { availLeft?: number; availTop?: number }
  const minW = Math.max(editorPopoutLimits.minWidth, Math.ceil(editorPopoutLimits.minWidth / scale))
  const minH = Math.max(editorPopoutLimits.minHeight, Math.ceil(editorPopoutLimits.minHeight / scale))
  const maxCss = Math.max(minW, Math.floor(editorPopoutLimits.maxSize / scale))
  const availWidthCss = Math.max(minW, Math.floor((screen.availWidth || 1280) / scale))
  const availHeightCss = Math.max(minH, Math.floor((screen.availHeight || 720) / scale))
  const box = sourceRoot?.getBoundingClientRect()
  const rawWidth = box && box.width > 0 ? Math.min(box.width, Math.max(minW, availWidthCss - Math.round(120 / scale))) : Math.round(760 / scale)
  const rawHeight = box && box.height > 0 ? Math.min(box.height, Math.max(minH, availHeightCss - Math.round(120 / scale))) : Math.round(560 / scale)
  return {
    width: Math.min(maxCss, clampPopoutSize(rawWidth, minW)),
    height: Math.min(maxCss, clampPopoutSize(rawHeight, minH))
  }
}

export function popoutBounds(sourceRoot: HTMLElement | undefined): { x: number; y: number; width: number; height: number } {
  const scale = pageZoomFactor()
  const sourceWin = sourceRoot?.ownerDocument.defaultView ?? window
  const screen = sourceWin.screen as Screen & { availLeft?: number; availTop?: number }
  const availLeft = Math.ceil((screen.availLeft ?? 0) / scale)
  const availTop = Math.ceil((screen.availTop ?? 0) / scale)
  const availWidth = Math.max(editorPopoutLimits.minWidth / scale, (screen.availWidth || 1280) / scale)
  const availHeight = Math.max(editorPopoutLimits.minHeight / scale, (screen.availHeight || 720) / scale)
  const box = sourceRoot?.getBoundingClientRect()
  const { width, height } = popoutSize(sourceRoot, scale)
  const desiredX = sourceWin.screenX / scale + (box ? box.x : 40 / scale) + 28 / scale
  const desiredY = sourceWin.screenY / scale + (box ? box.y : 40 / scale) + 28 / scale
  const maxX = Math.max(availLeft, Math.floor(availLeft + Math.max(0, availWidth - Math.min(width, editorPopoutLimits.grabWidth / scale) - 24 / scale)))
  const maxY = Math.max(availTop, Math.floor(availTop + Math.max(0, availHeight - (editorPopoutLimits.grabHeight + 40) / scale)))
  return {
    x: clampPopoutCoordinate(Math.max(availLeft, Math.min(desiredX, maxX))),
    y: clampPopoutCoordinate(Math.max(availTop, Math.min(desiredY, maxY))),
    width,
    height
  }
}

export function popoutBoundsAt(sourceRoot: HTMLElement | undefined, at: { readonly x: number; readonly y: number }): { x: number; y: number; width: number; height: number } {
  const scale = pageZoomFactor()
  const { width, height } = popoutSize(sourceRoot, scale)
  return { x: clampPopoutCoordinate(at.x - Math.round(80 / scale)), y: clampPopoutCoordinate(at.y - Math.round(16 / scale)), width, height }
}

export function measureWindowBounds(record: EditorPopoutRecord): EditorPopoutBounds {
  const view = record.window
  // Minimized Windows BrowserWindows report (-32000, -32000) and 0×0 content size: keep the last visible bounds.
  if (view.closed || view.innerWidth <= 0 || view.innerHeight <= 0 || view.screenX <= -30_000 || view.screenY <= -30_000) return record.bounds
  const scale = pageZoomFactor()
  const rawX = Math.round(view.screenX)
  let rawY = Math.round(view.screenY)
  const viewScreen = view.screen as Screen & { availTop?: number }
  const availTop = typeof viewScreen?.availTop === 'number' && Number.isFinite(viewScreen.availTop) ? Math.round(viewScreen.availTop) : 0
  if (rawY < availTop && rawY >= availTop - 16) rawY = availTop
  return {
    x: clampPopoutCoordinate(rawX),
    y: clampPopoutCoordinate(rawY),
    width: keptSize(clampPopoutSize(view.innerWidth * scale, editorPopoutLimits.minWidth), record.asked.width),
    height: keptSize(clampPopoutSize(view.innerHeight * scale, editorPopoutLimits.minHeight), record.asked.height)
  }
}

export interface OpenPopoutWindowOptions {
  readonly id: string
  readonly name: string
  readonly initialTitle: string
  readonly workspace: WorkspaceId
  readonly rootAttributes?: Readonly<Record<string, string>>
  readonly openRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly retryWithNudge?: { readonly sourceRoot: HTMLElement | undefined; readonly scale: number }
  readonly attachWindow: (target: Window, scope: WorkspaceId, kind: PopoutWindowKind) => Disposable
}

export interface OpenedPopoutWindow {
  readonly target: Window
  readonly frame: PopoutDocument
  readonly status: EditorStatusService
  readonly listeners: Disposable
  readonly finalRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

/**
 * Opens an `about:blank` editor popout window (with optional display-edge grab-strip nudges), prepares its mirrored
 * stylesheets/root, and attaches it to `WindowRegistry` under `workspace` + `'editor'` popout kind.
 */
export function openEditorPopoutWindow(options: OpenPopoutWindowOptions): OpenedPopoutWindow | undefined {
  let rect = options.openRect
  const openAt = (candidate: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): Window | null => {
    try { return window.open('about:blank', options.name, `left=${candidate.x},top=${candidate.y},width=${candidate.width},height=${candidate.height}`) } catch { return null }
  }
  let child = openAt(rect)
  if (!child && options.retryWithNudge) {
    const { sourceRoot, scale } = options.retryWithNudge
    const downDy = Math.ceil(24 / scale)
    const upDy = Math.ceil((editorPopoutLimits.grabHeight + 24) / scale)
    const leftDx = Math.ceil(editorPopoutLimits.grabWidth / scale)
    const candidates = [
      { ...rect, y: clampPopoutCoordinate(rect.y + downDy) },
      { ...rect, y: clampPopoutCoordinate(rect.y - upDy) },
      { ...rect, x: clampPopoutCoordinate(rect.x - leftDx) },
      { ...rect, x: clampPopoutCoordinate(rect.x - leftDx), y: clampPopoutCoordinate(rect.y + downDy) },
      { ...rect, x: clampPopoutCoordinate(rect.x - leftDx), y: clampPopoutCoordinate(rect.y - upDy) },
      popoutBounds(sourceRoot)
    ]
    for (const candidate of candidates) {
      child = openAt(candidate)
      if (child) { rect = candidate; break }
    }
  }
  if (!child) return undefined
  let prepared: PopoutDocument | undefined, attached: Disposable | undefined
  const status = new EditorStatusService(callback => nextFrame(callback))
  try {
    prepared = preparePopoutDocument(child, document, options.initialTitle)
    prepared.root.dataset.pane = 'editor'
    prepared.root.dataset.paneWorkspace = options.workspace
    if (options.rootAttributes) {
      for (const [attr, value] of Object.entries(options.rootAttributes)) prepared.root.setAttribute(attr, value)
    }
    attached = options.attachWindow(child, options.workspace, 'editor')
    return { target: child, frame: prepared, status, listeners: attached, finalRect: rect }
  } catch {
    status.dispose()
    attached?.dispose()
    prepared?.dispose()
    if (!child.closed) {
      try { child.close() } catch {}
      if (!child.closed) void window.varia?.closePopout?.(options.name).catch(() => {})
    }
    return undefined
  }
}

export interface BuildPopoutRecordOptions {
  readonly id: string
  readonly name: string
  readonly opened: OpenedPopoutWindow
  readonly dipBounds: EditorPopoutBounds
  readonly pendingInit: NonNullable<EditorPopoutRecord['pendingInit']>
  readonly suppressInitialFocus?: boolean
  /** Whether to keep the window when the user closes it, to ask about something first. */
  readonly holdsClose: () => boolean
  /** Gives the keyboard to what a window restored behind the active one shows, once the user first comes to it. */
  readonly onFirstFocus?: () => void
  readonly onClosed: () => void
}

/** Wires lifecycle listeners (`pagehide`, `resize`, optional startup focus suppression) onto an opened popout window. */
export function buildPopoutRecord(options: BuildPopoutRecordOptions): EditorPopoutRecord {
  const { target, frame, status, listeners } = options.opened
  const suppressInitialFocus = !!options.suppressInitialFocus
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  const onInitialFocus = (event: FocusEvent) => {
    if (!record.suppressInitialFocus) return
    event.stopImmediatePropagation()
    const refocusMain = !!record.refocusMainOnInitialFocus
    clearSuppress()
    if (refocusMain) try { window.focus() } catch {}
  }
  const clearSuppress = () => {
    record.suppressInitialFocus = false
    record.refocusMainOnInitialFocus = false
    if (focusTimer !== undefined) { clearTimeout(focusTimer); focusTimer = undefined }
    try { target.removeEventListener('focus', onInitialFocus) } catch {}
    try { target.removeEventListener('pointerdown', clearSuppress, true) } catch {}
  }
  const beforeUnload = (event: BeforeUnloadEvent) => { if (options.holdsClose()) event.preventDefault() }
  const first = suppressInitialFocus && options.onFirstFocus ? firstFocus(target, options.onFirstFocus) : undefined
  const resized = () => { record.bounds = measureWindowBounds(record) }
  const record: EditorPopoutRecord = {
    id: options.id,
    name: options.name,
    window: target,
    root: frame.root,
    status,
    bounds: options.dipBounds,
    asked: options.dipBounds,
    pendingInit: options.pendingInit,
    ...(suppressInitialFocus ? { suppressInitialFocus: true, refocusMainOnInitialFocus: false } : {}),
    title: frame.setTitle,
    dispose: () => {
      if (focusTimer !== undefined) { clearTimeout(focusTimer); focusTimer = undefined }
      try { target.removeEventListener('beforeunload', beforeUnload) } catch {}
      try { target.removeEventListener('pagehide', options.onClosed) } catch {}
      try { target.removeEventListener('resize', resized) } catch {}
      if (suppressInitialFocus) {
        try { target.removeEventListener('focus', onInitialFocus) } catch {}
        try { target.removeEventListener('pointerdown', clearSuppress, true) } catch {}
      }
      first?.dispose()
      status.dispose()
      listeners.dispose()
      frame.dispose()
    }
  }
  target.addEventListener('beforeunload', beforeUnload)
  target.addEventListener('pagehide', options.onClosed)
  target.addEventListener('resize', resized)
  if (suppressInitialFocus) {
    target.addEventListener('focus', onInitialFocus)
    target.addEventListener('pointerdown', clearSuppress, true)
    focusTimer = setTimeout(clearSuppress, 2000)
    // After the listener above, which keeps the focus that opening the window gave it from counting.
    first?.wait()
  }
  return record
}
