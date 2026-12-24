// What floats over an SSIS canvas (the selection bar, the minimap and the zoom buttons) and the cameras that keep content
// clear of it. The camera math is pure; only `measureCanvasOverlays` reads layout.
import { fit, zoomAt, type Camera, type Rect } from '../../plans/geometry'

interface Size { readonly width: number; readonly height: number }

/** A camera as an SSIS canvas keeps it, across remounts too. */
export interface CanvasCamera extends Camera {
  /** Present while the camera is still what zoom-to-fit chose: the canvas size and the content it was chosen for. */
  readonly fit?: Size & { readonly bounds: Rect }
}

export interface CanvasOverlays {
  /** Height kept free at the top for the selection bar, which is centred there. */
  readonly top: number
  /** The bottom-right corner the minimap takes, with its margin; absent while it is hidden. */
  readonly minimap?: Size
  /** The bottom-left corner the zoom buttons take, with their margin. */
  readonly nav?: Size
}

/** One row of the selection bar with its margins: the room kept for it even while nothing is selected. */
export const CANVAS_TOP_INSET = 48
const REVEAL_MARGIN = 16

/** Whether a canvas has room for the minimap beside its zoom buttons; styles.css hides it in a smaller one. */
export const minimapFits = ({ width, height }: Size) => width >= 440 && height >= 320

export function measureCanvasOverlays(surface: HTMLElement | null | undefined): CanvasOverlays {
  const shell = surface?.closest<HTMLElement>('.ssis-canvas-shell')
  if (!shell) return { top: CANVAS_TOP_INSET }
  const { clientWidth: width, clientHeight: height } = shell
  const hud = shell.querySelector<HTMLElement>('.ssis-canvas-hud-top')
  const minimap = shell.querySelector<HTMLElement>('.ssis-minimap')
  const nav = shell.querySelector<HTMLElement>('.ssis-canvas-hud-bl')
  return {
    top: Math.max(CANVAS_TOP_INSET, hud ? hud.offsetTop + hud.offsetHeight : 0),
    // A container query hides the minimap in a small canvas, where it has no size.
    ...(minimap && minimap.offsetWidth > 0 ? { minimap: { width: width - minimap.offsetLeft, height: height - minimap.offsetTop } } : {}),
    ...(nav && nav.offsetWidth > 0 ? { nav: { width: nav.offsetLeft + nav.offsetWidth, height: height - nav.offsetTop } } : {})
  }
}

function fitWithin(bounds: Rect, width: number, height: number, top: number, right: number, bottom: number): Camera {
  const roomX = width - right, roomY = height - top - bottom
  const scale = Math.max(0.2, Math.min(1, fit(bounds, Math.max(120, roomX), Math.max(120, roomY)).scale))
  return {
    scale,
    x: Math.round((roomX - bounds.width * scale) / 2 - bounds.x * scale),
    y: Math.round(top + (roomY - bounds.height * scale) / 2 - bounds.y * scale)
  }
}

/**
 * The zoom-to-fit camera, with an optional top inset (applied only on viewports taller than 180px). Content that would run
 * under the minimap is fitted beside it or above it instead, whichever leaves it larger.
 */
export function computeFitCamera(bounds: Rect, width: number, height: number, fitTopInset = 0, minimap?: Size): Camera {
  const top = height > 180 ? fitTopInset : 0
  const whole = fitWithin(bounds, width, height, top, 0, 0)
  if (!minimap) return whole
  const right = whole.x + (bounds.x + bounds.width) * whole.scale, bottom = whole.y + (bounds.y + bounds.height) * whole.scale
  if (right <= width - minimap.width || bottom <= height - minimap.height) return whole
  const beside = fitWithin(bounds, width, height, top, minimap.width, 0)
  const above = fitWithin(bounds, width, height, top, 0, minimap.height)
  if (Math.abs(beside.scale - above.scale) > 0.001) return beside.scale > above.scale ? beside : above
  // Equally large: the one that moves the content less.
  const moved = (camera: Camera) => Math.hypot(camera.x - whole.x, camera.y - whole.y)
  return moved(beside) <= moved(above) ? beside : above
}

/** Whether a canvas that is now `width` by `height` should zoom to fit again: nobody has panned, zoomed or changed its content since it last did. */
export function needsRefit(fit: CanvasCamera['fit'], bounds: Rect, width: number, height: number): boolean {
  if (!fit || (fit.width === width && fit.height === height)) return false
  return fit.bounds.x === bounds.x && fit.bounds.y === bounds.y && fit.bounds.width === bounds.width && fit.bounds.height === bounds.height
}

/**
 * The camera at 100% about the middle of the canvas. Where that shows none of `nodes`, it centers the content, or the node
 * nearest to its middle when the middle itself is empty.
 */
export function computeResetCamera(camera: Camera, { width, height }: Size, nodes: readonly Rect[], bounds: Rect, topInset = 0, minimap?: Size): Camera {
  const top = height > 180 ? topInset : 0
  const shows = (view: Camera) => nodes.some(node => node.x + view.x < width - REVEAL_MARGIN && node.x + node.width + view.x > REVEAL_MARGIN
    && node.y + view.y < height - REVEAL_MARGIN && node.y + node.height + view.y > top + REVEAL_MARGIN)
  const centerOn = (x: number, y: number): Camera => ({ scale: 1, x: Math.round(width / 2 - x), y: Math.round(top + (height - top) / 2 - y) })
  const reset = { ...zoomAt(camera, width / 2, height / 2, 1 / camera.scale), scale: 1 }
  if (nodes.length === 0 || width <= 0 || height <= 0 || shows(reset)) return reset
  const fitted = computeFitCamera(bounds, width, height, topInset, minimap)
  if (fitted.scale === 1) return fitted
  const middle = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  const centered = centerOn(middle.x, middle.y)
  if (shows(centered)) return centered
  const away = (node: Rect) => Math.hypot(node.x + node.width / 2 - middle.x, node.y + node.height / 2 - middle.y)
  const nearest = nodes.reduce((best, node) => away(node) < away(best) ? node : best)
  return centerOn(nearest.x + nearest.width / 2, nearest.y + nearest.height / 2)
}

function overlap(a: Rect, b: Rect): number {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
}

/** How far to move [start, start + size] so it lies in [low, high]; what is too long to fit starts at `low`. */
function shiftInto(start: number, size: number, low: number, high: number): number {
  if (start < low || size > high - low) return low - start
  return Math.min(0, high - start - size)
}

/**
 * The camera that shows `rect` with the least movement and the same zoom, clear of the selection bar, the minimap and the
 * zoom buttons. Null when it already is, or when there is no room to judge.
 */
export function computeRevealCamera(rect: Rect, camera: Camera, viewport: Size, overlays: CanvasOverlays): Camera | null {
  const { width, height } = viewport
  if (width <= 0 || height <= 0) return null
  const box: Rect = { x: camera.x + rect.x * camera.scale, y: camera.y + rect.y * camera.scale, width: rect.width * camera.scale, height: rect.height * camera.scale }
  const { minimap, nav } = overlays
  const obstacles: Rect[] = []
  if (minimap) obstacles.push({ x: width - minimap.width, y: height - minimap.height, width: minimap.width, height: minimap.height })
  if (nav) obstacles.push({ x: 0, y: height - nav.height, width: nav.width, height: nav.height })
  const top = height > 180 ? overlays.top : 0
  let best: { readonly covered: number; readonly distance: number; readonly dx: number; readonly dy: number } | undefined
  // Each corner is avoided by staying beside it or above it, or needs no avoiding when the box ends up clear of it anyway.
  for (const right of [0, minimap?.width ?? 0]) for (const left of [0, nav?.width ?? 0]) for (const bottom of [0, minimap?.height ?? 0, nav?.height ?? 0]) {
    const dx = shiftInto(box.x, box.width, left + REVEAL_MARGIN, width - right - REVEAL_MARGIN)
    const dy = shiftInto(box.y, box.height, top + REVEAL_MARGIN / 2, height - bottom - REVEAL_MARGIN)
    const moved: Rect = { ...box, x: box.x + dx, y: box.y + dy }
    const covered = obstacles.reduce((sum, obstacle) => sum + overlap(moved, obstacle), 0)
    const distance = Math.abs(dx) + Math.abs(dy)
    if (!best || covered < best.covered - 0.5 || (covered <= best.covered + 0.5 && distance < best.distance)) best = { covered, distance, dx, dy }
  }
  if (!best || best.distance < 0.5) return null
  return { x: Math.round(camera.x + best.dx), y: Math.round(camera.y + best.dy), scale: camera.scale }
}

/**
 * The camera that keeps those of `items` in view that were (partly) in view while the canvas was `before` in size, or null
 * when they still are. What was already out of sight stays there.
 */
export function computeKeepInViewCamera(items: readonly Rect[], camera: Camera, before: Size, now: Size, overlays: CanvasOverlays): Camera | null {
  const whole: Rect = { x: 0, y: 0, ...before }
  const seen = items.filter(item => overlap({ x: camera.x + item.x * camera.scale, y: camera.y + item.y * camera.scale, width: item.width * camera.scale, height: item.height * camera.scale }, whole) > 0)
  const bounds = unionRect(seen)
  return bounds && computeRevealCamera(bounds, camera, now, overlays)
}

/** The smallest rectangle around the given ones, or null for none. */
export function unionRect(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null
  const x = Math.min(...rects.map(rect => rect.x)), y = Math.min(...rects.map(rect => rect.y))
  return { x, y, width: Math.max(...rects.map(rect => rect.x + rect.width)) - x, height: Math.max(...rects.map(rect => rect.y + rect.height)) - y }
}
