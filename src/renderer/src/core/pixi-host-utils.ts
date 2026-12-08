// Low-level WebGL snapshot, backing-store query, disposal, and interaction listener helpers for PixiCanvasHost.
import type { Application } from 'pixi.js'
import type { Disposable } from './types'

export function getWebGLContext(app: Application | undefined): WebGLRenderingContext | undefined {
  return (app?.renderer as { gl?: WebGLRenderingContext } | undefined)?.gl
}

export function readWebGLBackingLimit(gl: WebGLRenderingContext | undefined): number {
  if (!gl) return Infinity
  const limits = [
    gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
    gl.getParameter(gl.MAX_TEXTURE_SIZE),
    ...Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null ?? [])
  ]
  const valid = limits.filter((value): value is number => typeof value === 'number' && value > 0)
  return valid.length > 0 ? Math.min(...valid) : Infinity
}

/**
 * Captures a synchronous 2D canvas snapshot of a live WebGL canvas before context release.
 * WebGL canvases use `preserveDrawingBuffer: false`, so `onDraw()` MUST run in this exact JS turn
 * immediately before `ctx2d.drawImage(app.canvas, ...)` so the snapshot is never blank.
 */
export function captureWebGLSnapshot(
  app: Application,
  ownerDocument: Document,
  width: number,
  height: number,
  onDraw: () => void
): HTMLCanvasElement | undefined {
  const gl = getWebGLContext(app)
  if (!gl || gl.isContextLost() || width <= 1 || height <= 1 || !app.canvas || app.canvas.width <= 0 || app.canvas.height <= 0) {
    return undefined
  }
  try {
    onDraw()
    const snapshot = ownerDocument.createElement('canvas')
    snapshot.width = app.canvas.width
    snapshot.height = app.canvas.height
    snapshot.style.display = 'block'
    snapshot.style.width = `${width}px`
    snapshot.style.height = `${height}px`
    snapshot.setAttribute('aria-hidden', 'true')
    snapshot.setAttribute('data-pixi-snapshot', 'true')
    const ctx2d = snapshot.getContext('2d')
    if (!ctx2d) return undefined
    ctx2d.drawImage(app.canvas, 0, 0, snapshot.width, snapshot.height)
    return snapshot
  } catch {
    return undefined
  }
}

/** Destroys a Pixi Application and explicitly forces `WEBGL_lose_context` after `app.destroy()` so Chromium frees the slot immediately. */
export function destroyPixiApp(app: Application, onContextLost: EventListener): void {
  const gl = getWebGLContext(app)
  const loseCtx = gl?.getExtension?.('WEBGL_lose_context')
  try { app.ticker?.stop() } catch { /* noop */ }
  try { app.canvas?.removeEventListener('webglcontextlost', onContextLost) } catch { /* noop */ }
  try { app.canvas?.remove() } catch { /* noop */ }
  try { app.destroy(true, { children: true, texture: true, textureSource: true }) } catch { /* Init may have failed before a renderer existed. */ }
  try { loseCtx?.loseContext() } catch { /* Extension unavailable or already lost. */ }
}

export interface HostInteractionHandlers {
  readonly onPointerDown: (event: PointerEvent) => void
  readonly onDragEnd: () => void
  readonly onInteract: () => void
  readonly onHoverIntent: () => void
  readonly onHoverLeave: () => void
}

/** Binds pointer, wheel, focus, dragover, and hover listeners on a Pixi host root and returns a Disposable cleanup. */
export function bindHostInteractionListeners(root: HTMLElement, handlers: HostInteractionHandlers): Disposable {
  root.addEventListener('pointerdown', handlers.onPointerDown, true)
  root.addEventListener('pointerup', handlers.onDragEnd, true)
  root.addEventListener('pointercancel', handlers.onDragEnd, true)
  root.addEventListener('lostpointercapture', handlers.onDragEnd, true)
  root.addEventListener('contextmenu', handlers.onDragEnd, true)
  root.addEventListener('wheel', handlers.onInteract, true)
  root.addEventListener('focusin', handlers.onInteract, true)
  root.addEventListener('dragover', handlers.onInteract, true)
  root.addEventListener('pointerenter', handlers.onHoverIntent)
  root.addEventListener('pointermove', handlers.onHoverIntent)
  root.addEventListener('pointerleave', handlers.onHoverLeave)
  return {
    dispose: () => {
      root.removeEventListener('pointerdown', handlers.onPointerDown, true)
      root.removeEventListener('pointerup', handlers.onDragEnd, true)
      root.removeEventListener('pointercancel', handlers.onDragEnd, true)
      root.removeEventListener('lostpointercapture', handlers.onDragEnd, true)
      root.removeEventListener('contextmenu', handlers.onDragEnd, true)
      root.removeEventListener('wheel', handlers.onInteract, true)
      root.removeEventListener('focusin', handlers.onInteract, true)
      root.removeEventListener('dragover', handlers.onInteract, true)
      root.removeEventListener('pointerenter', handlers.onHoverIntent)
      root.removeEventListener('pointermove', handlers.onHoverIntent)
      root.removeEventListener('pointerleave', handlers.onHoverLeave)
    }
  }
}
