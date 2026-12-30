// What floats over an SSIS canvas (the selection bar, the minimap and the zoom buttons) and the cameras that keep content
// clear of it. The camera math is pure; only `measureCanvasOverlays` reads layout.
import { fit, zoomAt, type Camera, type Rect } from '../../plans/geometry'

interface Size { readonly width: number; readonly height: number }

/** A camera as an SSIS canvas keeps it, across remounts too. */
export interface CanvasCamera extends Camera {
  /** Present while the camera is still what zoom-to-fit chose: the canvas size and the content it was chosen for. */
  readonly fit?: Size & { readonly bounds: Rect }
  /**
   * Present while the camera differs from the user's own view, or the fitted one, only to show what they follow: that view,
   * the canvas size it was for, whether a run had a part in it, and the canvas size and content this camera is for.
   */
  readonly roomier?: Size & { readonly camera: CanvasCamera; readonly run?: boolean; readonly now: Size & { readonly bounds: Rect } }
}

export interface CanvasOverlays {
  /** Height kept free at the top for the selection bar, which is centred there. */
  readonly top: number
  /** Where the selection bar ends while it shows. A low canvas, which keeps no room for it in advance, needs that much then. */
  readonly bar?: number
  /** The bottom-right corner the minimap takes, with its margin; absent while it is hidden. */
  readonly minimap?: Size
  /** The bottom-left corner the zoom buttons take, with their margin. */
  readonly nav?: Size
}

/** One row of the selection bar with its margins: the room kept for it even while nothing is selected. */
export const CANVAS_TOP_INSET = 48
const REVEAL_MARGIN = 16
/** Kept free around fitted content at any zoom: the focus ring of the canvas lies up to 6 px inside its edge. */
const FIT_MARGIN = 8
/** Below this the data flow canvas draws no path labels, and names can hardly be read. */
export const MIN_READABLE_SCALE = 0.35
/** Lowest zoom scale Fit to view and manual zoom-out accept so very large diagrams can still fit inside the viewport. */
export const MIN_FIT_SCALE = 0.05

/** Whether a canvas has room for the minimap beside its zoom buttons; styles.css hides it in a smaller one. */
export const minimapFits = ({ width, height }: Size) => width >= 440 && height >= 320

export function measureCanvasOverlays(surface: HTMLElement | null | undefined): CanvasOverlays {
  const shell = surface?.closest<HTMLElement>('.ssis-canvas-shell')
  if (!shell) return { top: CANVAS_TOP_INSET }
  const { clientWidth: width, clientHeight: height } = shell
  const hud = shell.querySelector<HTMLElement>('.ssis-canvas-hud-top')
  const minimap = shell.querySelector<HTMLElement>('.ssis-minimap')
  const nav = shell.querySelector<HTMLElement>('.ssis-canvas-hud-bl')
  const bar = hud && hud.offsetHeight > 0 ? hud.offsetTop + hud.offsetHeight : undefined
  return {
    top: Math.max(CANVAS_TOP_INSET, bar ?? 0),
    ...(bar === undefined ? {} : { bar }),
    // A container query hides the minimap in a small canvas, where it has no size.
    ...(minimap && minimap.offsetWidth > 0 ? { minimap: { width: width - minimap.offsetLeft, height: height - minimap.offsetTop } } : {}),
    ...(nav && nav.offsetWidth > 0 ? { nav: { width: nav.offsetLeft + nav.offsetWidth, height: height - nav.offsetTop } } : {})
  }
}

interface Insets { readonly top: number; readonly right?: number; readonly bottom?: number }

function fitWithin(bounds: Rect, width: number, height: number, { top, right = 0, bottom = 0 }: Insets): Camera {
  const roomX = width - right, roomY = height - top - bottom
  const scale = Math.max(MIN_FIT_SCALE, Math.min(1, fit(bounds, Math.max(120, roomX), Math.max(120, roomY)).scale))
  return {
    scale,
    x: Math.round((roomX - bounds.width * scale) / 2 - bounds.x * scale),
    y: Math.round(top + (roomY - bounds.height * scale) / 2 - bounds.y * scale)
  }
}

/** A canvas too low to keep room for the selection bar while nothing is selected. */
export const isLowCanvas = (height: number) => height <= 180
const topRoom = (overlays: CanvasOverlays, height: number) => isLowCanvas(height) ? overlays.bar ?? 0 : overlays.top

/**
 * The zoom-to-fit camera under the selection bar. Content that would run under the minimap is fitted beside it or above
 * it instead, whichever leaves it larger, and `content`, which is `bounds` without any margin, is kept out from under the
 * zoom buttons where that costs little size. A low canvas keeps clear of the bar only while it shows; there `content` is
 * what is fitted, and it stays readable.
 */
export function computeFitCamera(bounds: Rect, width: number, height: number, overlays: CanvasOverlays = { top: 0 }, content = bounds): Camera {
  const top = topRoom(overlays, height)
  if (isLowCanvas(height)) return fitLow(content, width, height, top, overlays.nav)
  return clearOfNav(fitBesideMinimap(bounds, width, height, top, overlays.minimap), content, { width, height }, overlays)
}

function fitBesideMinimap(bounds: Rect, width: number, height: number, top: number, minimap: Size | undefined): Camera {
  const whole = fitWithin(bounds, width, height, { top })
  if (!minimap) return whole
  const right = whole.x + (bounds.x + bounds.width) * whole.scale, bottom = whole.y + (bounds.y + bounds.height) * whole.scale
  if (right <= width - minimap.width || bottom <= height - minimap.height) return whole
  const beside = fitWithin(bounds, width, height, { top, right: minimap.width })
  const above = fitWithin(bounds, width, height, { top, bottom: minimap.height })
  if (Math.abs(beside.scale - above.scale) > 0.001) return beside.scale > above.scale ? beside : above
  // Equally large: the one that moves the content less.
  const moved = (camera: Camera) => Math.hypot(camera.x - whole.x, camera.y - whole.y)
  return moved(beside) <= moved(above) ? beside : above
}

/** Smaller is better than half covered by the zoom buttons, within reason. */
const LEAST_CLEAR_SHARE = 0.6

/** `camera`, or where it has `content` under the zoom buttons, the largest and then nearest one that shows all of it. */
function clearOfNav(camera: Camera, content: Rect, viewport: Size, overlays: CanvasOverlays): Camera {
  const { width, height } = viewport, { minimap, nav } = overlays, top = topRoom(overlays, height)
  if (!nav || overlap(withMargin(placed(content, camera)), navRect(nav, height)) === 0) return camera
  let best: Camera | undefined
  const moved = (view: Camera) => Math.hypot(view.x - camera.x, view.y - camera.y)
  for (const right of [0, minimap?.width ?? 0]) for (const left of [0, nav.width]) for (const bottom of [0, nav.height, minimap?.height ?? 0]) {
    const roomX = width - left - right, roomY = height - top - bottom
    const scale = Math.min(camera.scale, scaleWithin(content, roomX, roomY))
    if (scale < Math.max(MIN_FIT_SCALE, camera.scale * LEAST_CLEAR_SHARE)) continue
    const next = {
      scale,
      x: Math.round(left + (roomX - content.width * scale) / 2 - content.x * scale),
      y: Math.round(top + (roomY - content.height * scale) / 2 - content.y * scale)
    }
    // Rounding may leave part of a pixel behind an edge.
    const box = placed(content, next)
    if (hiddenArea(box, viewport, overlays) > box.width + box.height) continue
    if (!best || next.scale > best.scale + 0.001 || (next.scale > best.scale - 0.001 && moved(next) < moved(best))) best = next
  }
  return best ?? camera
}

/** Uses all of the room but the little margin. */
function fitLow(content: Rect, width: number, height: number, top: number, nav: Size | undefined): Camera {
  const scaleIn = (roomX: number, roomY: number) => Math.min(1, scaleWithin(content, roomX, roomY))
  const readable = Math.max(0.2, Math.min(MIN_READABLE_SCALE, scaleIn(width, height)))
  const place = (left: number, bottom: number): Camera => {
    const roomX = width - left, roomY = height - top - bottom, scale = Math.max(readable, scaleIn(roomX, roomY)), free = roomY - content.height * scale
    return {
      scale,
      x: Math.round(left + (roomX - content.width * scale) / 2 - content.x * scale),
      // What is too tall starts under the selection bar instead of behind it. What only just fits gives up its margin, not its end.
      y: Math.round(top + (free < 0 ? FIT_MARGIN : free / 2) - content.y * scale)
    }
  }
  const whole = place(0, 0)
  if (!nav) return whole
  const shown = withMargin(placed(content, whole))
  if (shown.x >= nav.width || shown.y + shown.height <= height - nav.height) return whole
  const above = place(0, nav.height), beside = place(nav.width, 0)
  // Where it has to stay readable, it may be too large for that room.
  const clear = [
    ...(withMargin(placed(content, above)).height <= height - top - nav.height + 0.5 ? [above] : []),
    ...(withMargin(placed(content, beside)).width <= width - nav.width + 0.5 ? [beside] : [])
  ].filter(({ scale }) => scale >= whole.scale * LEAST_CLEAR_SHARE)
  return clear.reduce((best, next) => next.scale > best.scale + 0.001 ? next : best, clear[0] ?? whole)
}

/** Whether a canvas that is now `width` by `height` should zoom to fit again: nobody has panned, zoomed or changed its content since it last did. */
export function needsRefit(fit: CanvasCamera['fit'], bounds: Rect, width: number, height: number): boolean {
  if (!fit || (fit.width === width && fit.height === height)) return false
  return isSameRect(fit.bounds, bounds)
}

export const isSameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

/**
 * The camera at 100% about the middle of the canvas. Where that shows none of `nodes`, it centers the content, or the node
 * nearest to its middle when the middle itself is empty.
 */
export function computeResetCamera(camera: Camera, { width, height }: Size, nodes: readonly Rect[], bounds: Rect, overlays: CanvasOverlays = { top: 0 }, content = bounds): Camera {
  const top = topRoom(overlays, height)
  const shows = (view: Camera) => nodes.some(node => node.x + view.x < width - REVEAL_MARGIN && node.x + node.width + view.x > REVEAL_MARGIN
    && node.y + view.y < height - REVEAL_MARGIN && node.y + node.height + view.y > top + REVEAL_MARGIN)
  const centerOn = (x: number, y: number): Camera => ({ scale: 1, x: Math.round(width / 2 - x), y: Math.round(top + (height - top) / 2 - y) })
  const reset = { ...zoomAt(camera, width / 2, height / 2, 1 / camera.scale), scale: 1 }
  if (nodes.length === 0 || width <= 0 || height <= 0 || shows(reset)) return reset
  const fitted = computeFitCamera(bounds, width, height, overlays, content)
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

/**
 * How far to move [start, start + size] so it lies in [from, to] with these margins. They shrink where that makes it fit;
 * what is too long even then starts at its margin.
 */
function shiftInto(start: number, size: number, from: number, to: number, before: number, after: number): number {
  const spare = to - from - size, share = spare < 0 ? 1 : Math.min(1, spare / (before + after))
  const low = from + before * share, high = to - after * share
  if (start < low || spare < 0) return low - start
  return Math.min(0, high - start - size)
}

const placed = (rect: Rect, camera: Camera): Rect => ({ x: camera.x + rect.x * camera.scale, y: camera.y + rect.y * camera.scale, width: rect.width * camera.scale, height: rect.height * camera.scale })

const withMargin = ({ x, y, width, height }: Rect): Rect => ({ x: x - FIT_MARGIN, y: y - FIT_MARGIN, width: width + 2 * FIT_MARGIN, height: height + 2 * FIT_MARGIN })

/** The scale at which `content` fills this room but for its margin. */
const scaleWithin = (content: Rect, roomX: number, roomY: number) => Math.min(Math.max(1, roomX - 2 * FIT_MARGIN) / content.width, Math.max(1, roomY - 2 * FIT_MARGIN) / content.height)

/** `rect` with the margin that a fitted diagram has where it is not low; it shrinks with the zoom. */
export const withRoom = ({ x, y, width, height }: Rect): Rect => ({ x: x - 8, y: y - 8, width: width + 16, height: height + 16 })

const navRect = (nav: Size, height: number): Rect => ({ x: 0, y: height - nav.height, ...nav })

/** How much of `box` cannot be seen: outside the canvas, or behind the selection bar, the minimap or the zoom buttons. */
function hiddenArea(box: Rect, { width, height }: Size, overlays: CanvasOverlays): number {
  const { minimap, nav } = overlays, top = topRoom(overlays, height)
  return box.width * box.height - overlap(box, { x: 0, y: top, width, height: height - top })
    + (minimap ? overlap(box, { x: width - minimap.width, y: height - minimap.height, ...minimap }) : 0)
    + (nav ? overlap(box, navRect(nav, height)) : 0)
}

/**
 * The camera that shows `rect` with the least movement and the same zoom, clear of the selection bar, the minimap and the
 * zoom buttons. Null when it already is, or when there is no room to judge. A camera that still fits the diagram to this
 * canvas stays unless `rect` is hidden: moving it for a margin of a few pixels would end the fit.
 */
export function computeRevealCamera(rect: Rect, camera: CanvasCamera, viewport: Size, overlays: CanvasOverlays): Camera | null {
  const { width, height } = viewport
  if (width <= 0 || height <= 0) return null
  const box = placed(rect, camera), { minimap, nav } = overlays, top = topRoom(overlays, height)
  if (camera.fit?.width === width && camera.fit.height === height && hiddenArea(box, viewport, overlays) < box.width * box.height * 0.01) return null
  let best: { readonly covered: number; readonly distance: number; readonly dx: number; readonly dy: number } | undefined
  // Each corner is avoided by staying beside it or above it, or needs no avoiding when the box ends up clear of it anyway.
  for (const right of [0, minimap?.width ?? 0]) for (const left of [0, nav?.width ?? 0]) for (const bottom of [0, minimap?.height ?? 0, nav?.height ?? 0]) {
    const dx = shiftInto(box.x, box.width, left, width - right, REVEAL_MARGIN, REVEAL_MARGIN)
    const dy = shiftInto(box.y, box.height, top, height - bottom, REVEAL_MARGIN / 2, REVEAL_MARGIN)
    const moved: Rect = { ...box, x: box.x + dx, y: box.y + dy }
    const covered = hiddenArea(moved, viewport, overlays)
    const distance = Math.abs(dx) + Math.abs(dy)
    if (!best || covered < best.covered - 0.5 || (covered <= best.covered + 0.5 && distance < best.distance)) best = { covered, distance, dx, dy }
  }
  if (!best || best.distance < 0.5) return null
  return { x: Math.round(camera.x + best.dx), y: Math.round(camera.y + best.dy), scale: camera.scale }
}

/** How much of `items` together cannot be seen, from 0 to 1. Of the items themselves: a corner between them may lie under the minimap. */
function hiddenShare(items: readonly Rect[], camera: Camera, viewport: Size, overlays: CanvasOverlays): number {
  const size = items.reduce((sum, item) => sum + item.width * item.height, 0) * camera.scale ** 2
  return items.reduce((sum, item) => sum + hiddenArea(placed(item, camera), viewport, overlays), 0) / size
}

/** Whether each of `items` is on the canvas and clear of what floats over it, but for a few pixels. Together they would hide how much of one is covered. */
export const areClear = (items: readonly Rect[], camera: Camera, viewport: Size, overlays: CanvasOverlays): boolean => items.every(item => hiddenShare([item], camera, viewport, overlays) < 0.02)

/** `computeRevealCamera` for several items. Where they do not all fit, it moves only to show more of them, or else the first one. */
export function computeRevealItemsCamera(items: readonly Rect[], camera: CanvasCamera, viewport: Size, overlays: CanvasOverlays): Camera | null {
  const all = unionRect(items)
  if (!all || viewport.width <= 0 || viewport.height <= 0) return null
  let least = hiddenShare(items, camera, viewport, overlays), best: Camera | null = null
  if (camera.fit?.width === viewport.width && camera.fit.height === viewport.height && areClear(items, camera, viewport, overlays)) return null
  for (const rect of [all, items[0]!]) {
    const next = computeRevealCamera(rect, camera, viewport, overlays)
    if (!next) {
      if (rect === all) return null
      continue
    }
    const hidden = hiddenShare(items, next, viewport, overlays)
    if (areClear(items, next, viewport, overlays) || items.length === 1) return next
    if (hidden < least - 0.001) { least = hidden; best = next }
  }
  return best
}

/**
 * `computeRevealItemsCamera` for a line between two cards. Where both `ends` do not fit, it shows the line with its label
 * instead, and where even that is too long only the label, so that something of the line itself can always be seen.
 */
export function computeRevealLineCamera(ends: readonly Rect[], line: readonly { readonly x: number; readonly y: number }[], label: Rect, camera: CanvasCamera, viewport: Size, overlays: CanvasOverlays): Camera | null {
  const whole = unionRect([label, ...line.map(({ x, y }) => ({ x: x - 8, y: y - 8, width: 16, height: 16 }))])!
  for (const items of [ends, [whole]]) {
    const next = computeRevealItemsCamera(items, camera, viewport, overlays)
    if (areClear(items, next ?? camera, viewport, overlays)) return next
  }
  return computeRevealItemsCamera([label], camera, viewport, overlays)
}

/**
 * The camera that keeps those of `items` in view that were (partly) in view while the canvas was `before` in size, or null
 * when they still are. What was already out of sight stays there. Where a pan would still hide more of an item that was at
 * least half in view, it zooms out as far as names can still be read.
 */
export function computeKeepInViewCamera(items: readonly Rect[], camera: Camera, before: Size, now: Size, overlays: CanvasOverlays): Camera | null {
  const seen = items.filter(item => isOnCanvas(item, camera, before))
  if (seen.length === 0 || now.width <= 0 || now.height <= 0) return null
  const panned = computeRevealItemsCamera(seen, { x: camera.x, y: camera.y, scale: camera.scale }, now, overlays), target = panned ?? camera
  const hidden = hiddenShare(seen, target, now, overlays)
  // A few pixels are not worth another zoom.
  if (areClear(seen, target, now, overlays)) return panned
  const cutBefore = (item: Rect) => cutShare(item, camera, before)
  const mostly = seen.filter(item => cutBefore(item) <= 0.5)
  if (!mostly.some(item => hiddenShare([item], target, now, overlays) > cutBefore(item) + 0.01)) return panned
  // Items that only just reached into the canvas may take the names of the others below what can be read.
  for (const group of [seen, mostly]) {
    const tight = unionRect(group)!, bounds = withRoom(tight)
    // Clear of the zoom buttons, or, where that leaves the names too small to read, as clear of them as a pan can get.
    for (const around of [overlays, { ...overlays, nav: undefined }]) {
      const fitted = computeFitCamera(bounds, now.width, now.height, around, tight)
      if (fitted.scale < Math.min(MIN_READABLE_SCALE, camera.scale) || fitted.scale >= camera.scale) continue
      const shown = computeRevealItemsCamera(seen, fitted, now, overlays)
      const best = shown && hiddenShare(seen, shown, now, overlays) < hiddenShare(seen, fitted, now, overlays) ? shown : fitted
      if (hiddenShare(seen, best, now, overlays) < hidden) return best
    }
  }
  return panned
}

/** How much of `item`, from 0 to 1, a canvas of this size cuts off. */
export const cutShare = (item: Rect, camera: Camera, size: Size): number => hiddenShare([item], camera, size, { top: 0 })

/** Whether any of `item` is on a canvas of this size. */
export const isOnCanvas = (item: Rect, camera: Camera, size: Size): boolean => overlap(placed(item, camera), { x: 0, y: 0, ...size }) > 0

/** Whether a laid out canvas shows none of the items, as after a reload that removed the ones it was scrolled to. */
export const showsNone = (items: readonly Rect[], camera: Camera, size: Size): boolean => size.width > 0 && size.height > 0 && !items.some(item => isOnCanvas(item, camera, size))

/** The smallest rectangle around the given ones, or null for none. */
export function unionRect(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null
  const x = Math.min(...rects.map(rect => rect.x)), y = Math.min(...rects.map(rect => rect.y))
  return { x, y, width: Math.max(...rects.map(rect => rect.x + rect.width)) - x, height: Math.max(...rects.map(rect => rect.y + rect.height)) - y }
}
